// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RecordReceipt } from '../../../contracts/records.ts'
import type { ReviewFields } from '../../../contracts/review-fields.ts'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { ModelReceipts, type Receipt } from './ModelReceipts.tsx'
import { createSessionClient } from './session-client.ts'
import type { ReviewDecisionControl, ReviewModels } from './ReviewDecision.tsx'
import { ReviewFieldsPanel } from './ReviewFieldsPanel.tsx'
import { modelRequests } from './model-requests.ts'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)

const uuid = () => crypto.randomUUID()
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const reason = '已与原文逐字核对。'
const value = '蓝色'
function delayed() {
  let resolve!: (value: RecordReceipt) => void
  const promise = new Promise<RecordReceipt>(done => { resolve = done })
  return { promise, resolve }
}

function panel(host = false, original = value, control?: ReviewDecisionControl) {
  const modelId = 'synthetic.test'
  const jobId = uuid()
  const target = { recordId: uuid(), revisionId: uuid(), version: 2, runId: uuid() }
  const saved = { ...target, version: 3, revisionId: uuid() }
  const undone = { ...saved, version: 4, revisionId: uuid() }
  const sourceRefs = [{ sourceId: uuid(), version: 3, locator: { kind: 'text' as const, start: 0, end: 2 } }]
  const second = { ...structuredClone(sourceRefs[0]!), sourceId: uuid() }
  const result: ModelSuggestions = { transcript: value, suggestions: [value, '绿色'].map((text, i) => ({
    id: uuid(), role: i ? 'result' : 'observation', uncertain: false, value: text,
    sourceRefs: i ? [second] : sourceRefs, reason: '颜色描述',
  })) }
  const item: Receipt = {
    job: { modelId, jobId, status: 'succeeded', elapsedMs: 12, failure: null },
    request: { modelId, sourceRefs: [...sourceRefs, second], context: '', targetVersions: [{ recordId: target.recordId, version: target.version }] },
    preview: { modelId, previewId: uuid(), scopeDigest: 'a'.repeat(64), expiresAt: '2026-12-28T00:00:00.000Z',
      renderedInputs: { context: '', items: [{ kind: 'text', text: original }, { kind: 'text', text: '绿色' }] } },
    result,
  }
  const states = ['new', 'same', 'conflict', 'conflict', 'disputed', 'manual'] as const
  const fields: ReviewFields['fields'] = states.map((_, i) => ({
    fieldVersionId: uuid(), label: '颜色 ' + (i + 1), meaning: '颜色', method: '目测', role: i === 5 ? 'result' : 'observation',
    subject: '试样甲', unit: null, reference: null, timepoint: null,
    current: [null, value, '红色', null, '棕色', null][i]!,
  }))
  const options: ReviewFields = { jobId, target, fields, pairs: result.suggestions.flatMap((s, index) =>
    fields.map(({ fieldVersionId }, i) => ({ fieldVersionId, suggestionId: s.id,
      state: index ? (i === 5 ? 'new' : 'manual') : states[i]! }))) }
  const read = vi.fn(async () => structuredClone(options))
  const adopt = vi.fn<NonNullable<ReviewModels['adopt']>>().mockResolvedValue(saved)
  const correct = vi.fn<NonNullable<ReviewModels['correct']>>().mockResolvedValue(saved)
  const adoptBatch = vi.fn<NonNullable<ReviewModels['adoptBatch']>>()
  const undo = vi.fn<NonNullable<ReviewModels['undoAdoption']>>().mockResolvedValue(undone)
  const rejectSuggestion = vi.fn<ReturnType<typeof modelRequests>['rejectSuggestion']>()
  const undoRejection = vi.fn<ReturnType<typeof modelRequests>['undoRejection']>()
  const models = { ...modelRequests(read), adopt, correct, adoptBatch, undoAdoption: undo, rejectSuggestion, undoRejection }
  const session = new AbortController()
  const view = (index: number, active = true, signal = session.signal) =>
    host ? <ModelReceipts items={[item]} active={active} models={models} signal={signal} update={() => {}} /> :
    <ReviewFieldsPanel candidate={result.suggestions[index]!.id} item={item} active={active}
      models={models} result={result} signal={signal} {...(control && { control })} />
  const { rerender } = render(view(0))
  if (host) click('对照原文逐项复核')
  const select = (i: number) => change('比对字段', fields[i]!.fieldVersionId)
  async function choose(i = 0) {
    click('核对目标字段')
    await screen.findByLabelText('比对字段')
    select(i)
  }
  async function write() {
    await choose()
    click('采纳到记录')
    change('写入理由', reason)
    click('确认采纳')
  }
  return { adopt, correct, adoptBatch, undo, read, item, target, saved, undone, session, result, fields, select, choose, write,
    rejectSuggestion, undoRejection,
    show: (...args: Parameters<typeof view>) => rerender(view(...args)) }
}

test('逐项核对来源与版本，换字段或建议清除确认，采纳与撤销分别二次确认', async () => {
  const { adopt, undo, item, saved, result, fields, choose, select, show } = panel()
  await choose()
  click('采纳到记录')
  expect(screen.getByText('依据 材料 1 · 第 3 版 · 原文第 1 至 2 字')).toBeTruthy()
  expect(screen.getByText('建议值 蓝色')).toBeTruthy()
  expect(screen.getByText('颜色 1 · 观察 · 第 2 版')).toBeTruthy()
  for (const invalid of ['', '  ', '\u0000', '\ud800', '甲'.repeat(4097)]) {
    change('写入理由', invalid)
    expect(button('确认采纳').disabled).toBe(true)
  }
  change('写入理由', reason)
  select(1)
  absent('确认采纳')
  click('采纳到记录')
  expect(screen.getByLabelText<HTMLTextAreaElement>('写入理由').value).toBe('')
  show(1); show(0)
  absent('确认采纳')
  await choose()
  click('采纳到记录')
  click('取消写入')
  expect(adopt).not.toHaveBeenCalled()
  click('采纳到记录')
  change('写入理由', reason)
  const confirm = button('确认采纳')
  fireEvent.click(confirm); fireEvent.click(confirm)
  await screen.findByText('已采纳到记录 · 第 3 版')
  expect(adopt).toHaveBeenCalledTimes(1)
  expect(adopt).toHaveBeenCalledWith(item.job, item.request, {
    suggestionId: result.suggestions[0]!.id, fieldVersionId: fields[0]!.fieldVersionId, action: 'accept', reason,
  }, expect.any(String), expect.any(AbortSignal))
  click('撤销本次写入')
  show(0, false); show(0)
  absent('确认撤销写入')
  click('撤销本次写入')
  click('取消撤销')
  expect(undo).not.toHaveBeenCalled()
  click('撤销本次写入')
  click('确认撤销写入')
  await screen.findByText('已撤销本次写入 · 第 4 版')
  expect(undo).toHaveBeenCalledTimes(1)
  expect(undo.mock.calls[0]![0]).toBe(saved)
  expect(undo.mock.calls[0]![1]).not.toEqual(adopt.mock.calls[0]![3])
  absent('撤销本次写入')
  absent('核对目标字段')
})

test('争议、手工项及无原值的候选冲突不能写。已有确认值只准标争议，后续改动阻止撤销', async () => {
  const { adopt, undo, choose, select } = panel()
  await choose(3)
  for (const index of [3, 4, 5]) {
    select(index)
    absent('采纳到记录')
    absent('标记争议')
  }
  select(2)
  absent('采纳到记录')
  click('标记争议')
  expect(screen.getByText('原值 红色')).toBeTruthy()
  change('写入理由', reason)
  click('确认标记争议')
  await screen.findByText('已标记争议 · 第 3 版')
  expect(adopt.mock.calls[0]![2]).toMatchObject({ action: 'flag', reason })
  undo.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  click('撤销本次写入')
  click('确认撤销写入')
  expect((await screen.findByRole('alert')).textContent).toContain('请到记录历史核对')
  absent('重试原撤销')
  absent('撤销本次写入')
  expect(undo).toHaveBeenCalledTimes(1)
})

test('原值与依据均已存在且未新增修订时，不能撤销原版', async () => {
  const { adopt, target, choose } = panel()
  adopt.mockResolvedValueOnce(target)
  await choose(1)
  click('采纳到记录')
  change('写入理由', reason)
  click('确认采纳')
  await screen.findByText('依据已齐，未新增版本 · 第 2 版')
  absent('撤销本次写入')
  click('继续核对字段')
  expect(screen.getByLabelText('比对字段')).toBeTruthy()
})

test('换建议和隐藏不接收迟到写入，恢复后仅可按原参数原键重试。丢失撤销回执也保留原凭据和键', async () => {
  const { write, adopt, undo, show, saved } = panel()
  const first = delayed()
  adopt.mockReturnValueOnce(first.promise)
  await write()
  show(1)
  expect(adopt.mock.calls[0]![4].aborted).toBe(true)
  await act(async () => first.resolve(saved))
  absent('重试原写入')
  absent('撤销本次写入')
  absent('核对目标字段')
  show(0)
  absent('返回核对')
  expect(adopt).toHaveBeenCalledTimes(1)
  click('重试原写入')
  await screen.findByText('已采纳到记录 · 第 3 版')
  expect(adopt.mock.calls[1]!.slice(0, 4)).toEqual(adopt.mock.calls[0]!.slice(0, 4))
  undo.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED', 0, true))
  click('撤销本次写入')
  click('确认撤销写入')
  await screen.findByRole('button', { name: '重试原撤销' })
  show(0, false); show(0)
  expect(undo).toHaveBeenCalledTimes(1)
  click('重试原撤销')
  await screen.findByText('已撤销本次写入 · 第 4 版')
  expect(undo.mock.calls[1]![0]).toBe(saved)
  expect(undo.mock.calls[1]![1]).toBe(undo.mock.calls[0]![1])
})

test.each([
  ['REVIEW_LINK_REQUIRED', '关联原始证据'], ['STALE_PREVIEW', '重新选择'], ['VERSION_CONFLICT', '重新选择'],
  ['NOT_FOUND', '重新选择'], ['OPERATION_REUSED', '操作编号冲突'],
])('%s 不放行旧目标或自动换键', async (code, message) => {
  const { write, adopt, show } = panel()
  adopt.mockRejectedValueOnce(new SessionRequestError(code, code === 'NOT_FOUND' ? 404 : 409))
  await write()
  expect((await screen.findByRole('alert')).textContent).toContain(message)
  show(1); show(0)
  absent('重试原写入')
  absent('核对目标字段')
  if (code !== 'REVIEW_LINK_REQUIRED') absent('返回核对')
  expect(adopt).toHaveBeenCalledTimes(1)
})

test('跨版回执不算成功，换会话拒收迟到结果且不复用旧键', async () => {
  const { write, adopt, saved, show, session } = panel()
  const late = delayed()
  adopt.mockResolvedValueOnce({ ...saved, version: 5 }).mockReturnValueOnce(late.promise)
  await write()
  fireEvent.click(await screen.findByRole('button', { name: '重试原写入' }))
  session.abort()
  show(0, true, new AbortController().signal)
  await act(async () => late.resolve(saved))
  absent('撤销本次写入')
  absent('重试原写入')
  expect(button('核对目标字段')).toBeTruthy()
  expect(adopt).toHaveBeenCalledTimes(2)
})

test('409 缺原证据经会话客户端确认拒绝后，可以返回核对另一独立建议，使用新键', async () => {
  const { write, choose, adopt, saved, result, read } = panel(true)
  const client = createSessionClient(async url => {
    if (String(url) === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (String(url).endsWith('/adopt')) return Response.json({
      error: { code: 'REVIEW_LINK_REQUIRED', retryable: false },
    }, { status: 409 })
    throw new Error('Unexpected synthetic request')
  })
  adopt.mockImplementationOnce(client.bindModels(await client.current()).adopt)
  await write()
  expect((await screen.findByRole('alert')).textContent).toContain('关联原始证据')
  click('返回核对')
  absent('确认采纳')
  expect(adopt).toHaveBeenCalledTimes(1)
  change('选择建议', result.suggestions[1]!.id)
  await choose(5)
  expect(read).toHaveBeenCalledTimes(2)
  click('采纳到记录')
  change('写入理由', '确认第二份原文')
  click('确认采纳')
  await screen.findByText('已采纳到记录 · 第 ' + saved.version + ' 版')
  expect(adopt.mock.calls[1]![2].suggestionId).toBe(result.suggestions[1]!.id)
  expect(adopt.mock.calls[1]![3]).not.toEqual(adopt.mock.calls[0]![3])
})

test('仅错误码相同，状态异常或结果待重试时不得释放原操作', async () => {
  const { write, adopt } = panel()
  adopt.mockRejectedValueOnce(new SessionRequestError('REVIEW_LINK_REQUIRED', 503))
    .mockRejectedValueOnce(new SessionRequestError('REVIEW_LINK_REQUIRED', 409, true))
  await write()
  for (let retry = 0; retry < 2; retry++) {
    const button = await screen.findByRole('button', { name: '重试原写入' })
    absent('返回核对')
    fireEvent.click(button)
  }
  await screen.findByText('已采纳到记录 · 第 3 版')
  expect(new Set(adopt.mock.calls.map(args => args[3])).size).toBe(1)
})

test('正式拒绝只结清选中项，切回仍有回执，撤销后恢复未决状态和采纳入口', async () => {
  const { item, result, rejectSuggestion, undoRejection, adopt, choose } = panel(true)
  const first = result.suggestions[0]!
  const receipt = {
    rejectionId: uuid(), origin: { jobId: item.job.jobId, suggestionId: first.id },
    basis: { sourceRefs: first.sourceRefs, targetRef: null }, reason, recordedAt: '2026-12-28T01:02:03.000Z',
    reversal: null,
  }
  rejectSuggestion.mockResolvedValueOnce(receipt)
  undoRejection.mockResolvedValueOnce({ ...receipt, reversal: { reason: '重新核对', recordedAt: '2026-12-28T01:02:04.000Z' } })
  click('拟拒绝（草稿）')
  absent('拒绝此建议')
  expect(rejectSuggestion).not.toHaveBeenCalled()
  click('撤回本项选择')
  click('拒绝此建议')
  change('拒绝理由', reason)
  click('确认拒绝')
  await screen.findByText('已拒绝此建议')
  expect(screen.getByText(/共 2 项，未决 1 项，已处理 1 项/)).toBeTruthy()
  expect(rejectSuggestion.mock.calls[0]![2]).toEqual({ suggestionId: first.id, reason, confirmed: true })
  absent('拟拒绝（草稿）')
  click('下一个未决项')
  absent('撤销拒绝')
  expect(screen.getByLabelText<HTMLSelectElement>('选择建议').value).toBe(result.suggestions[1]!.id)
  change('选择建议', first.id)
  click('撤销拒绝')
  change('撤销理由', '重新核对')
  click('确认撤销拒绝')
  await screen.findByText('已撤销拒绝')
  expect(undoRejection.mock.calls[0]![0]).toBe(receipt.rejectionId)
  expect(screen.getByText(/共 2 项，未决 2 项，已处理 0 项/)).toBeTruthy()
  await choose()
  expect(button('采纳到记录').disabled).toBe(false)
  expect(adopt).not.toHaveBeenCalled()
})

test('草稿拒绝或更正会阻止采纳原值，清空本项后须重新确认。真实回执同步更新未决数和导航', async () => {
  const { choose, adopt, result } = panel(true)
  await choose()
  click('拟拒绝（草稿）')
  absent('采纳到记录')
  click('撤回本项选择')
  click('采纳到记录')
  change('手工更正内容', '青色')
  absent('确认采纳')
  change('复核说明', '按纸本修正')
  click('拟更正本项')
  absent('采纳到记录')
  click('撤回本项选择')
  absent('采纳到记录')
  click('清空本项草稿')
  expect(screen.getByLabelText<HTMLTextAreaElement>('手工更正内容').value).toBe('')
  expect(adopt).not.toHaveBeenCalled()
  absent('确认采纳')
  click('采纳到记录')
  change('写入理由', reason)
  click('确认采纳')
  await screen.findByText('已采纳到记录 · 第 3 版')
  expect(screen.getByText(/共 2 项，未决 1 项/)).toBeTruthy()
  absent('撤销上一步')
  absent('拟拒绝（草稿）')
  absent('拟采纳本项')
  click('下一个未决项')
  const selection = screen.getByLabelText<HTMLSelectElement>('选择建议')
  expect(selection.value).toBe(result.suggestions[1]!.id)
  expect(selection.options[0]!.textContent).toContain('已采纳到记录')
  click('下一个未决项')
  expect(selection.value).toBe(result.suggestions[1]!.id)
  change('选择建议', result.suggestions[0]!.id)
  click('撤销本次写入')
  click('确认撤销写入')
  await screen.findByText('已撤销本次写入 · 第 4 版')
  expect(screen.getByText(/共 2 项，未决 2 项/)).toBeTruthy()
  absent('采纳到记录')
})

test('换建议后丢回执仍只能按原键重试，原值已核对无需新版本时不重复采纳', async () => {
  const { choose, adopt, result, target } = panel(true)
  adopt.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED', 0, true)).mockResolvedValueOnce(target)
  await choose(1)
  click('采纳到记录')
  change('写入理由', reason)
  click('确认采纳')
  await screen.findByRole('alert')
  absent('拟拒绝（草稿）')
  absent('返回核对')
  change('选择建议', result.suggestions[1]!.id)
  absent('重试原写入')
  click('拟拒绝（草稿）')
  change('选择建议', result.suggestions[0]!.id)
  click('重试原写入')
  await screen.findByText('依据已齐，未新增版本 · 第 2 版')
  expect(adopt.mock.calls[1]!.slice(0, 4)).toEqual(adopt.mock.calls[0]!.slice(0, 4))
  click('继续核对字段')
  await choose(1)
  absent('采纳到记录')
  absent('撤销本次写入')
  expect(screen.getByText(/共 2 项，未决 1 项，已处理 1 项/)).toBeTruthy()
  expect(button('下一个未决项').disabled).toBe(false)
  click('下一个未决项')
  expect(screen.getByLabelText<HTMLSelectElement>('选择建议').value).toBe(result.suggestions[1]!.id)
  expect(screen.getByText('本次草稿 · 拟拒绝')).toBeTruthy()
  expect(adopt).toHaveBeenCalledTimes(2)
})

function previewCorrection(raw = '青色') {
  click('人工更正')
  change('更正值', raw)
  change('更正理由', reason)
  click('预览更正')
}

test('逐项人工更正对照实际原文，取消不提交。只确认单字段，撤销用本次新版本的原回执', async () => {
  const { choose, correct, adopt, adoptBatch, undo, item, saved, result, fields } = panel(true, '青色')
  await choose()
  click('人工更正')
  const editor = within(screen.getByRole('region', { name: '人工更正字段' }))
  expect(editor.getByText('建议值 蓝色')).toBeTruthy()
  expect(editor.getByText('依据 材料 1 · 第 3 版 · 原文第 1 至 2 字')).toBeTruthy()
  expect(editor.getByText('原文 青色')).toBeTruthy()
  expect(editor.queryByText(/绿色/)).toBeNull()
  expect(editor.getByLabelText<HTMLTextAreaElement>('更正值').value).toBe('')
  absent('采纳到记录')
  change('更正值', '浅青色')
  change('更正理由', reason)
  click('预览更正')
  click('返回修改')
  expect(screen.getByLabelText<HTMLTextAreaElement>('更正理由').value).toBe(reason)
  change('更正值', '青色')
  click('预览更正')
  click('取消更正')
  expect(correct).not.toHaveBeenCalled()
  previewCorrection()
  const preview = within(screen.getByRole('region', { name: '确认人工更正' }))
  expect(preview.getByText('人工更正值 青色')).toBeTruthy()
  expect(preview.getByText('更正理由 ' + reason)).toBeTruthy()
  expect(preview.queryByRole('textbox')).toBeNull()
  expect(correct).not.toHaveBeenCalled()
  const confirm = button('确认写入更正')
  fireEvent.click(confirm); fireEvent.click(confirm)
  await screen.findByText('已人工更正 · 第 3 版')
  expect(screen.getByText('人工更正值 青色')).toBeTruthy()
  expect(screen.getByText(/共 2 项，未决 1 项/)).toBeTruthy()
  expect(correct).toHaveBeenCalledTimes(1)
  expect(correct).toHaveBeenCalledWith(item.job, item.request, {
    action: 'correct', suggestionId: result.suggestions[0]!.id, fieldVersionId: fields[0]!.fieldVersionId,
    raw: '青色', reason, confirmed: true,
  }, expect.any(String), expect.any(AbortSignal))
  expect(adopt).not.toHaveBeenCalled()
  expect(adoptBatch).not.toHaveBeenCalled()
  absent('拟更正本项')
  click('撤销本次写入')
  click('取消撤销')
  expect(undo).not.toHaveBeenCalled()
  click('撤销本次写入')
  click('确认撤销写入')
  await screen.findByText('已撤销本次写入 · 第 4 版')
  expect(undo.mock.calls[0]![0]).toBe(saved)
  expect(undo.mock.calls[0]![1]).not.toBe(correct.mock.calls[0]![3])
  expect(screen.getByText(/共 2 项，未决 2 项/)).toBeTruthy()
  absent('人工更正')
})

function expectCorrectionDraft(raw: string, explanation: string) {
  expect(screen.getByLabelText<HTMLTextAreaElement>('更正值').value).toBe(raw)
  expect(screen.getByLabelText<HTMLTextAreaElement>('更正理由').value).toBe(explanation)
  absent('确认写入更正')
}

test('手动切回未决建议，重新核对同版同字段后只恢复更正草稿，取消即清空', async () => {
  const { choose, result, correct, adopt } = panel(true, '青色')
  await choose()
  previewCorrection()
  expect(button('确认写入更正')).toBeTruthy()
  change('选择建议', result.suggestions[1]!.id)
  absent('确认写入更正')
  await choose(5)
  click('人工更正')
  expectCorrectionDraft('', '')
  change('更正值', '墨绿色')
  change('更正理由', '第二项待查。')

  change('选择建议', result.suggestions[0]!.id)
  expect(screen.queryByLabelText('比对字段')).toBeNull()
  absent('确认写入更正')
  await choose()
  expect(screen.queryByLabelText('更正值')).toBeNull()
  click('人工更正')
  expectCorrectionDraft('青色', reason)
  expect(button('预览更正').disabled).toBe(false)
  click('取消更正')
  click('人工更正')
  expectCorrectionDraft('', '')

  change('选择建议', result.suggestions[1]!.id)
  await choose(5)
  click('人工更正')
  expectCorrectionDraft('墨绿色', '第二项待查。')
  expect(correct).not.toHaveBeenCalled()
  expect(adopt).not.toHaveBeenCalled()
})

test.each(['会话信号', '目标修订'])('%s 变化后，即使建议与字段编号相同也不恢复旧更正草稿', async boundary => {
  const { choose, show, target, session, correct } = panel()
  await choose()
  previewCorrection()
  show(1)
  if (boundary === '目标修订') target.revisionId = uuid()
  show(0, true, boundary === '会话信号' ? new AbortController().signal : session.signal)
  await choose()
  click('人工更正')
  expectCorrectionDraft('', '')
  expect(correct).not.toHaveBeenCalled()
})

test('更正入口只接受明确的新空字段。更换字段、草稿只读和隐藏均撤掉未提交的确认', async () => {
  const { choose, select, correct, adopt, show } = panel(true)
  await choose()
  previewCorrection()
  for (const index of [1, 2, 3, 4, 5]) {
    select(index)
    absent('人工更正')
    absent('确认写入更正')
  }
  select(0)
  previewCorrection()
  absent('拟拒绝（草稿）')
  expect(screen.queryByLabelText('复核说明')).toBeNull()
  click('取消更正')
  click('拟拒绝（草稿）')
  absent('确认写入更正')
  absent('人工更正')
  click('撤回本项选择')
  click('人工更正')
  expect(screen.getByLabelText<HTMLTextAreaElement>('更正值').value).toBe('')
  change('更正值', '青色')
  change('更正理由', reason)
  click('预览更正')
  show(0, false); show(0)
  absent('确认写入更正')
  expect(correct).not.toHaveBeenCalled()
  expect(adopt).not.toHaveBeenCalled()
})

test('更正时不让普通草稿撤销覆盖输入，另一项写入后保留只读草稿供复制或放弃', async () => {
  const { choose, result, correct, adopt } = panel(true, '青色')
  click('拟拒绝（草稿）')
  click('撤回本项选择')
  await choose()
  previewCorrection()
  expect(button('撤销上一步').disabled).toBe(true)
  click('下一个未决项')
  await choose(5)
  previewCorrection('淡绿')
  click('确认写入更正')
  await screen.findByText('已人工更正 · 第 3 版')
  change('选择建议', result.suggestions[0]!.id)
  const retained = within(screen.getByRole('region', { name: '未提交的更正' }))
  expect(retained.getByText('青色')).toBeTruthy()
  expect(retained.getByText(reason)).toBeTruthy()
  absent('确认写入更正')
  click('放弃这项更正草稿')
  expect(screen.queryByRole('region', { name: '未提交的更正' })).toBeNull()
  expect(correct).toHaveBeenCalledTimes(1)
  expect(adopt).not.toHaveBeenCalled()
})

test('即使返回 new，也不能更正已有值或含糊的建议', async () => {
  const { fields, result, choose, show, correct } = panel()
  fields[0]!.current = '橙色'
  await choose()
  absent('人工更正')
  show(1)
  result.suggestions[1]!.uncertain = true
  await choose(5)
  absent('人工更正')
  expect(correct).not.toHaveBeenCalled()
})

test('材料定位和实际预览长度不符时不开放人工更正', async () => {
  const { choose, correct } = panel(false, '青')
  await choose()
  absent('人工更正')
  expect(correct).not.toHaveBeenCalled()
})

test('更正值和理由独立校验，换建议重新选择并按该项的材料次序定位', async () => {
  const { choose, correct, show } = panel()
  await choose()
  click('人工更正')
  change('更正理由', reason)
  for (const invalid of ['', value, '  ', '\u0000', '\ud800', '青'.repeat(4097)]) {
    change('更正值', invalid)
    expect(button('预览更正').disabled).toBe(true)
  }
  change('更正值', '青'.repeat(4096))
  for (const invalid of ['', '  ', '\u0000', '\ud800', '甲'.repeat(4001)]) {
    change('更正理由', invalid)
    expect(button('预览更正').disabled).toBe(true)
  }
  change('更正理由', '甲'.repeat(4000))
  click('预览更正')
  expect(button('确认写入更正')).toBeTruthy()
  show(1)
  absent('确认写入更正')
  await choose(5)
  click('人工更正')
  expect(screen.getByText('依据 材料 2 · 第 3 版 · 原文第 1 至 2 字')).toBeTruthy()
  expect(screen.getByText('原文 绿色')).toBeTruthy()
  expect(screen.queryByText('原文 蓝色')).toBeNull()
  expect(screen.getByLabelText<HTMLTextAreaElement>('更正理由').value).toBe('')
  expect(correct).not.toHaveBeenCalled()
})

test('数值更正保留精度，展示固定单位，提交不带字段定义', async () => {
  const original = '实际时长 25.00 分钟'
  const control = { readOnly: false, report: vi.fn() }
  const { item, result, fields, choose, correct } = panel(false, original, control)
  const suggestion = result.suggestions[0]!
  suggestion.role = 'duration'
  suggestion.value = '实际时长 20 分钟'
  suggestion.reason = '时长描述'
  const ref = item.request.sourceRefs[0]!
  if (ref.locator.kind !== 'text') throw new Error('Expected a text fixture')
  ref.locator.start = 9
  ref.locator.end = ref.locator.start + original.length
  result.transcript = original
  Object.assign(fields[0]!, { role: 'actual', meaning: '实际时长', label: '时长', unit: '分钟' })
  await choose()
  click('人工更正')
  expect(screen.getByText(/单位固定为 分钟/)).toBeTruthy()
  expect(screen.getByText('依据 材料 1 · 第 3 版 · 原文第 10 至 ' + ref.locator.end + ' 字')).toBeTruthy()
  change('更正理由', reason)
  for (const raw of ['25 分钟', '25.0.0', 'NaN', '1'.repeat(257)]) {
    change('更正值', raw)
    expect(button('预览更正').disabled).toBe(true)
  }
  change('更正值', '25.00')
  click('预览更正')
  expect(screen.getByText('人工更正值 25.00 分钟')).toBeTruthy()
  expect(control.report).not.toHaveBeenCalled()
  click('确认写入更正')
  await screen.findByText('已人工更正 · 第 3 版')
  expect(control.report.mock.calls).toEqual([['writing'], ['corrected']])
  expect(correct.mock.calls[0]![2]).toEqual({
    action: 'correct', suggestionId: suggestion.id, fieldVersionId: fields[0]!.fieldVersionId,
    raw: '25.00', reason, confirmed: true,
  })
})

test('更正迟到、回执未变或重试被拒均不换键。只允许回到原建议核对原提交', async () => {
  const { correct, undo, choose, saved, target, result } = panel(true, '青色')
  const late = delayed()
  correct.mockReturnValueOnce(late.promise).mockResolvedValueOnce(target)
    .mockRejectedValueOnce(new SessionRequestError('REVIEW_LINK_REQUIRED', 409))
  await choose()
  previewCorrection()
  click('确认写入更正')
  change('选择建议', result.suggestions[1]!.id)
  expect(correct.mock.calls[0]![4].aborted).toBe(true)
  await act(async () => late.resolve(saved))
  absent('重试原写入')
  absent('撤销本次写入')
  change('选择建议', result.suggestions[0]!.id)
  for (let retry = 0; retry < 3; retry++) {
    const retryButton = await screen.findByRole('button', { name: '重试原写入' })
    absent('返回核对')
    absent('人工更正')
    absent('撤销本次写入')
    fireEvent.click(retryButton)
  }
  await screen.findByText('已人工更正 · 第 3 版')
  expect(correct).toHaveBeenCalledTimes(4)
  for (const args of correct.mock.calls.slice(1)) expect(args.slice(0, 4)).toEqual(correct.mock.calls[0]!.slice(0, 4))
  undo.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED', 0, true))
  click('撤销本次写入')
  click('确认撤销写入')
  fireEvent.click(await screen.findByRole('button', { name: '重试原撤销' }))
  await screen.findByText('已撤销本次写入 · 第 4 版')
  expect(undo.mock.calls[1]![0]).toBe(saved)
  expect(undo.mock.calls[1]![1]).toBe(undo.mock.calls[0]![1])
})
