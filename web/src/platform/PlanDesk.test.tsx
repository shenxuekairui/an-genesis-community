// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { ExecutePlansReceipt } from '../../../contracts/execute-plans.ts'
import type { BindingDetail } from '../../../contracts/record-bindings.ts'
import { isTemplateVersion } from '../../../contracts/template-version.ts'
import { createSamplePreparationStarterTemplate } from '../../../modules/templates/catalog.ts'
import { responseError, SessionRequestError } from './request-error.ts'
import { starterClient } from './starter-client.ts'
import { planClient } from './plan-client.ts'
import { canPropose, plannedEntry, templateRows } from './plan-fields.ts'
import { compareFields, fieldSlots } from './field-merge.ts'
import { PlanDesk } from './PlanDesk.tsx'
import { FieldMergeUndo, type UndoCheck } from './FieldMergeUndo.tsx'

afterEach(cleanup)
const uuid = () => crypto.randomUUID()
const stamp = '2026-12-27T00:00:00.000Z'
const pointer = () => ({ recordId: uuid(), revisionId: uuid(), version: 1 })
function plan(): RecordDetail {
  return { ...pointer(), kind: 'plan', createdAt: stamp, modifiedAt: stamp, filing: 'unfiled',
    body: '', execution: 'planned', relatedIds: [], mergedIds: [], mergedInto: null, sections: {},
    sourceRefs: [], events: [], occurred: { precision: 'unknown', localDate: null } }
}
function history(...rows: RecordDetail[]) {
  return { items: rows.map(snapshot => ({ snapshot, revisionId: snapshot.revisionId, version: snapshot.version,
    authorId: uuid(), createdAt: stamp, reason: null, restores: null, undoes: null, evidence: [],
    action: snapshot.version === 1 ? 'create' : 'edit' })) }
}
function list(...rows: RecordDetail[]) {
  return {
    items: rows.map(record => ({ record, title: '', summary: '', folderIds: [], folderLabels: [],
      countsAsRun: !!record.runId, hasUntranscribedImage: false, hasExternalOnly: false })),
    asOf: stamp, totalMatched: rows.length, nextCursor: null, distinctRunCount: rows.filter(r => r.runId).length,
    scope: { folderId: null, sort: 'occurred_desc', kind: null, execution: null, filing: null },
  }
}

const content = createSamplePreparationStarterTemplate()
function fixture() {
  const pins = content.modules.flatMap(group => group.fields).map(f => ({
    key: f.key, fieldId: uuid(), fieldVersionId: uuid(), version: 2,
  }))
  const template = { content, pins, templateId: uuid(), removed: false, version: 3 }
  if (!isTemplateVersion(template)) throw new Error('BAD_FIXTURE')
  const definitions = templateRows(template).map(row => row.field)
  const quantity = definitions.find(f => f.definition.input.kind === 'quantity' && f.definition.role === 'planned')!
  const choice = definitions.find(f => f.definition.input.kind === 'single' && f.definition.role === 'planned')!
  const definition = { templateId: template.templateId, version: template.version }
  const fields = definitions.map(field => {
    const entry = field === quantity ? plannedEntry(field, '0.00') : field === choice ? plannedEntry(field, '稀释定容') : undefined
    return { fieldVersionId: field.fieldVersionId, ...(entry && { entry }) }
  })
  const bindings = { template: definition, fields }
  const path = '/record-templates/' + template.templateId + '?version=3'
  return { template, quantity, choice, bindings, definitions, path }
}

type Transport = Parameters<typeof planClient>[0]
function host(f: ReturnType<typeof fixture>, route: Transport, installed = true) {
  const abort = new AbortController()
  const guard = vi.fn()
  const error = (code: string) => new SessionRequestError(code)
  const transport = vi.fn<Transport>((path, options, status) =>
    path === f.path ? Promise.resolve(f.template) : route(path, options, status))
  const client = planClient(transport, guard, abort.signal, error)
  const templates = starterClient(async () => ({ next: null, items: installed ? [{
    templateId: f.template.templateId, title: f.template.content.title, version: 3, removed: false,
  }] : [] }), guard, abort.signal, error)
  const props = { client, templates, onDirtyChange: vi.fn(), onLock: vi.fn(), active: true, offline: false }
  const writes = () => transport.mock.calls.flatMap(([, options]) => options.method === 'POST' ? [options] : [])
  return { props, client, transport, abort, guard, writes }
}

const button = (name: string | RegExp) => screen.findByRole('button', { name })
const receipt = ({ recordId, revisionId, version }: RecordDetail) => ({ recordId, revisionId, version })

function executionHost(...initial: RecordDetail[]) {
  const f = fixture()
  let records = initial
  const h = host(f, async path => {
    if (path.startsWith('/catalog/records?')) return list(...records)
    const row = records.find(item => path === '/records/' + item.recordId + '/fields?version=' + item.version)
    if (!row) throw new Error(path)
    return { ...receipt(row), definitions: f.definitions, bindings: f.bindings }
  })
  const view = vi.spyOn(h.client, 'view')
  const send = vi.fn<(signal?: AbortSignal) => Promise<ExecutePlansReceipt>>()
  const prepare = vi.spyOn(h.client, 'prepareExecution').mockReturnValue({ send })
  return { ...h, view, send, prepare, replace: (...rows: RecordDetail[]) => { records = rows } }
}

const pick = (row: RecordDetail) => screen.findByRole('checkbox', { name: '选择计划 ' + row.recordId }) as Promise<HTMLInputElement>
const consent = () => screen.getByLabelText('确认所选计划已实际执行') as HTMLInputElement
async function reviewPlans(...selected: RecordDetail[]) {
  for (const row of selected) fireEvent.click(await pick(row))
  fireEvent.click(await button('复核所选计划'))
  await screen.findByLabelText('执行状态')
}
function executionReceipt(...rows: RecordDetail[]): ExecutePlansReceipt {
  return { state: 'running', addedRuns: rows.length, rows: rows.map(row => ({
    recordId: row.recordId, version: row.version + 1, revisionId: uuid(), runId: uuid(),
  })) }
}

test('execution uses the issued versions only, requires fresh consent and refreshes without converting planned values', async () => {
  const a = { ...plan(), body: '试验甲' }
  const b = { ...plan(), body: '试验乙', version: 2 }
  const h = executionHost(a, b, { ...plan(), mergedInto: uuid() }, { ...plan(), mergedIds: [uuid()] },
    { ...plan(), execution: 'ended', runId: uuid() })
  render(<PlanDesk {...h.props} />)
  expect((await pick(a)).checked).toBe(false)
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  await reviewPlans(b, a)
  expect(h.prepare).not.toHaveBeenCalled()
  expect(screen.getAllByText('0.00 mg/mL')).toHaveLength(2)
  expect(screen.getByText(/原计划值保持不变，不计为实测值/)).toBeTruthy()
  expect((await pick(a)).disabled).toBe(true)
  const send = await button('提交计划执行')
  expect(send.matches(':disabled')).toBe(true)
  fireEvent.click(consent())
  fireEvent.change(screen.getByLabelText('执行状态'), { target: { value: 'running' } })
  expect(consent().checked).toBe(false)
  fireEvent.click(consent())
  const result = executionReceipt(b, a)
  h.replace({ ...b, ...result.rows[0]!, execution: 'running' }, { ...a, ...result.rows[1]!, execution: 'running' })
  h.send.mockResolvedValueOnce(result)
  act(() => { fireEvent.click(send); fireEvent.click(send) })
  const panel = await screen.findByRole('region', { name: '执行回执' })
  expect(h.prepare).toHaveBeenCalledOnce()
  expect(h.send).toHaveBeenCalledOnce()
  const [selected, state, approved] = h.prepare.mock.calls[0]!
  expect(state).toBe('running')
  expect(approved).toBe(true)
  expect(selected).toHaveLength(2)
  for (const [i, row] of result.rows.entries()) {
    expect(selected[i]).toBe(h.view.mock.calls[i]![0])
    expect(panel.textContent).toContain(row.runId)
    expect(panel.textContent).toContain(row.revisionId)
    expect(panel.textContent).toContain('执行第 ' + row.version + ' 版')
  }
  await screen.findByText('实验库执行次数 2')
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('page changes and rejected replays cannot replace the original execution attempt', async () => {
  const row = plan()
  const h = executionHost(row)
  const { rerender } = render(<PlanDesk {...h.props} />)
  await reviewPlans(row)
  const result: ExecutePlansReceipt = { ...executionReceipt(row), state: 'ended' }
  h.send.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
    .mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
    .mockResolvedValueOnce(result)
  fireEvent.click(consent())
  fireEvent.click(await button('提交计划执行'))
  await button('重试原提交')
  rerender(<PlanDesk {...h.props} active={false} />)
  rerender(<PlanDesk {...h.props} offline />)
  expect((await button('重试原提交')).matches(':disabled')).toBe(true)
  rerender(<PlanDesk {...h.props} />)
  fireEvent.click(await button('重试原提交'))
  await screen.findByText(/尚未核实首次提交结果/)
  expect((await button('刷新列表')).matches(':disabled')).toBe(true)
  expect((await pick(row)).disabled).toBe(true)
  expect(consent().disabled).toBe(true)
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(true)
  h.replace({ ...row, ...result.rows[0]!, execution: 'ended' })
  fireEvent.click(await button('重试原提交'))
  await screen.findByText('实验库执行次数 1')
  expect(h.prepare).toHaveBeenCalledOnce()
  expect(h.send).toHaveBeenCalledTimes(3)
})

test('only a definitive pinned-version refusal can settle an interrupted retry', async () => {
  const row = plan()
  const h = executionHost(row)
  render(<PlanDesk {...h.props} />)
  await reviewPlans(row)
  h.send.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
    .mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
    .mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, undefined, 0, false))
  fireEvent.click(consent())
  fireEvent.click(await button('提交计划执行'))
  await screen.findByText(/尚未核实首次提交结果/)
  fireEvent.click(await button('重试原提交'))
  await screen.findByText(/尚未核实首次提交结果/)
  expect((await button('刷新列表')).matches(':disabled')).toBe(true)
  fireEvent.click(await button('重试原提交'))
  await screen.findByText(/所选计划版本已变化/)
  expect(h.prepare).toHaveBeenCalledOnce()
  expect((await button('刷新列表')).matches(':enabled')).toBe(true)
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('a definitive first refusal permits refresh, and an account change retires a pending execution', async () => {
  const row = plan()
  const h = executionHost(row)
  const { rerender } = render(<PlanDesk {...h.props} />)
  await reviewPlans(row)
  h.send.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, undefined, 0, false))
  fireEvent.click(consent())
  fireEvent.click(await button('提交计划执行'))
  await screen.findByText(/所选计划版本已变化/)
  expect(screen.queryByRole('button', { name: '重试原提交' })).toBeNull()
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(false)
  fireEvent.click(await button('刷新列表'))
  await reviewPlans(row)
  expect(consent().checked).toBe(false)
  let settle!: (receipt: ExecutePlansReceipt) => void
  h.send.mockImplementationOnce(() => new Promise<ExecutePlansReceipt>(resolve => { settle = resolve }))
  fireEvent.click(consent())
  fireEvent.click(await button('提交计划执行'))
  const other = executionHost()
  rerender(<PlanDesk {...other.props} />)
  expect(h.send.mock.calls[1]![0]?.aborted).toBe(true)
  await act(async () => settle({ ...executionReceipt(row), state: 'ended' }))
  await screen.findByText('暂无历史记录。')
  expect(screen.queryByRole('region', { name: '执行回执' })).toBeNull()
  expect(other.prepare).not.toHaveBeenCalled()
})

test('lost receipt reuses one frozen plan, failed verification only retries reads and preserves explicit zero', async () => {
  const f = fixture()
  const first = { ...plan(), body: '合成新方案' }
  let writes = 0, reads = 0
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return writes > 1 ? list(first) : list()
    if (request.method === 'POST') {
      if (++writes === 1) throw new SessionRequestError('NETWORK_INTERRUPTED')
      if (writes === 2) throw new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false)
      return receipt(first)
    }
    if (path === '/records/' + first.recordId + '/revisions') return history(first)
    if (path === '/records/' + first.recordId + '/fields?version=1') {
      if (++reads === 1) throw new Error('NETWORK_INTERRUPTED')
      return { ...receipt(first), bindings: f.bindings, definitions: f.definitions }
    }
    throw new Error(path)
  })
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/样品制备与分装/))
  const quantity = await screen.findByLabelText('目标浓度或配比')
  const submit = await button('创建计划')
  fireEvent.change(quantity, { target: { value: '0 mg/mL' } })
  expect(submit.matches(':disabled')).toBe(true)
  fireEvent.change(quantity, { target: { value: '0.00' } })
  fireEvent.change(screen.getByLabelText('制备方法'), { target: { value: '稀释定容' } })
  fireEvent.change(screen.getByLabelText('计划名称'), { target: { value: first.body } })
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(true)
  act(() => { fireEvent.click(submit); fireEvent.click(submit) })
  const retry = await button('用原请求重试')
  expect(h.writes()).toHaveLength(1)
  expect(screen.queryByRole('button', { name: '结束核对并刷新列表' })).toBeNull()
  expect(screen.getByRole('button', { name: '刷新列表' }).matches(':disabled')).toBe(true)
  expect(h.writes()[0]!.body).toEqual({
    record: { kind: 'plan', execution: 'planned', body: first.body }, bindings: f.bindings,
  })
  expect(quantity.matches(':disabled')).toBe(true)
  fireEvent.click(retry)
  await screen.findByText(/仍未核实首次创建结果/)
  expect(submit.matches(':disabled')).toBe(true)
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(true)
  fireEvent.click(await button('用原请求重试'))
  fireEvent.click(await button('重新核对已保存计划'))
  await screen.findByText('新计划已保存并核对，未增加执行次数。')
  await screen.findByText('已确认 · 0.00 mg/mL')
  expect(h.writes()).toHaveLength(3)
  for (const write of h.writes().slice(1)) {
    expect(write.operationId).toBe(h.writes()[0]!.operationId)
    expect(write.body).toEqual(h.writes()[0]!.body)
  }
  expect(reads).toBe(2)
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('select a historical revision after template retirement, copy only explicit safe pins without old text or evidence', async () => {
  const f = fixture()
  const original: RecordDetail = { ...plan(), kind: 'experiment', execution: 'ended', runId: uuid(), body: '旧正文',
    sourceRefs: [{ sourceId: uuid(), version: 1 }], sections: { result: '实际测量' } }
  const current = { ...original, revisionId: uuid(), version: 2 }
  const saved = { ...plan(), relatedIds: [original.recordId] }
  const past: BindingDetail = { ...receipt(original), bindings: structuredClone(f.bindings), definitions: f.definitions }
  const entry = past.bindings!.fields.find(slot => slot.fieldVersionId === f.quantity.fieldVersionId)!.entry!
  entry.evidence = original.sourceRefs
  const kept = [f.choice, f.quantity]
  const copied = { ...receipt(saved), bindings: { fields: [
    { fieldVersionId: f.choice.fieldVersionId }, f.bindings.fields.find(slot => slot.fieldVersionId === f.quantity.fieldVersionId)!,
  ] }, definitions: kept }
  const base = '/records/' + original.recordId
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return list(current)
    if (path === base + '/revisions') return history(original, current)
    if (path === base + '/fields?version=2') return { ...receipt(current), bindings: null, definitions: [] }
    if (path === base + '/fields?version=1') return past
    if (request.method === 'POST') return receipt(saved)
    if (path === '/records/' + saved.recordId + '/revisions') return history(saved)
    if (path === '/records/' + saved.recordId + '/fields?version=1') return copied
    throw new Error(path)
  }, false)
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/旧正文/))
  const version = await screen.findByLabelText('记录版本')
  expect((version as HTMLSelectElement).value).toBe('2')
  fireEvent.change(version, { target: { value: '1' } })
  await screen.findByText('已确认 · 0.00 mg/mL')
  expect(screen.queryByLabelText('复制制备完成时间')).toBeNull()
  expect(screen.queryByLabelText('复制样品体系说明')).toBeNull()
  fireEvent.change(screen.getByLabelText('复制目标浓度或配比'), { target: { value: 'value' } })
  fireEvent.change(screen.getByLabelText('复制制备方法'), { target: { value: 'blank' } })
  fireEvent.click(await button('复制为新计划'))
  await screen.findByText('新计划已保存并核对，未增加执行次数。')
  expect(h.writes().map(w => w.body)).toEqual([{ copyPlan: { ...receipt(original), fields: kept.map(field =>
    ({ fieldVersionId: field.fieldVersionId, includeProposed: field === f.quantity })) } }])
  const view = within(screen.getByRole('region', { name: '计划详情' }))
  expect(view.getByText('已确认 · 0.00 mg/mL')).toBeTruthy()
  expect(view.getAllByText(/mg\/mL/)).toHaveLength(1)
  expect(view.queryByText(/旧正文|实际测量|稀释定容/)).toBeNull()
  expect(view.getByText('未填写')).toBeTruthy()
})

test('forged handles, mismatched history, disputed proposals and out-of-domain values fail closed', async () => {
  const f = fixture(), source = plan()
  const h = host(f, async path => path.startsWith('/catalog/') ? list(source)
    : { ...receipt(source), bindings: f.bindings, definitions: [...f.definitions].reverse() })
  const another = host(f, async () => list())
  const template = await h.client.template(f.template.templateId, 3)
  expect(() => another.client.create(template, '', new Map())).toThrow('INVALID_INPUT')
  expect(() => h.client.create(template, '', new Map([[f.choice.fieldVersionId, '非法选项']]))).toThrow('INVALID_INPUT')
  const row = (await h.client.list()).items[0]!
  await expect(h.client.view(row)).rejects.toThrow('INVALID_RESPONSE')
  await expect(another.client.view(row)).rejects.toThrow('INVALID_INPUT')
  const entry = plannedEntry(f.quantity, '0.00')!
  for (const patch of [{ disputed: true }, { runId: uuid() }, { timepoint: '错误' }, { role: 'actual' as const },
    { status: 'rejected' as const }, { measurementId: uuid() }, { subjectRef: { id: uuid(), version: 1, kind: 'sample' as const } }]) {
    expect(canPropose(f.quantity, { ...entry, ...patch })).toBe(false)
  }
  expect(h.writes()).toHaveLength(0)
})

test('an expired or replaced session cannot reveal a prior account or complete a stale read', async () => {
  const f = fixture()
  const h = host(f, async () => list())
  const other = host(f, async () => list(), false)
  const { rerender } = render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/样品制备与分装/))
  fireEvent.change(await screen.findByLabelText('计划名称'), { target: { value: '前账号私有' } })
  rerender(<PlanDesk {...other.props} />)
  expect(screen.queryByDisplayValue('前账号私有')).toBeNull()
  await screen.findByText(/暂无可用模板/)
  other.guard.mockImplementation(() => { throw new SessionRequestError('STALE_SESSION') })
  fireEvent.click(await button('刷新列表'))
  await waitFor(() => expect(other.props.onLock).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('region', { name: '实验计划' })).toBeNull()
  const pending = h.client.template(f.template.templateId, 3)
  h.abort.abort()
  await expect(pending).rejects.toThrow()
})

test('read-back containing execution or prior content never confirms success or creates a second record', async () => {
  const f = fixture(), saved = plan()
  let contaminated = { ...saved, body: '旧记录正文' }
  const h = host(f, async (path, request) => {
    if (request.method === 'POST') return receipt(saved)
    if (path.endsWith('/revisions')) return history(contaminated)
    throw new Error(path)
  })
  const template = await h.client.template(f.template.templateId, 3)
  const attempt = h.client.create(template, '', new Map())
  await expect(attempt.save()).rejects.toThrow('INVALID_RESPONSE')
  expect(attempt.confirmed).toBe(true)
  contaminated = { ...saved, runId: uuid(), execution: 'running' }
  await expect(attempt.save()).rejects.toThrow('INVALID_RESPONSE')
  expect(h.writes()).toHaveLength(1)
})

test('an empty historical quantity keeps its pinned unit, timepoint and reference through a definition-only copy', async () => {
  const f = structuredClone(fixture())
  const original = { ...plan(), body: '不同单位的两个版本' }
  const current = { ...original, revisionId: uuid(), version: 2 }
  const saved = { ...plan(), relatedIds: [original.recordId] }
  const { fieldVersionId } = f.quantity
  f.quantity.definition.timepoint = '配制前'
  const old = { ...receipt(original), definitions: f.definitions, bindings: {
    template: f.bindings.template,
    fields: f.definitions.map(field => field !== f.quantity ? { fieldVersionId: field.fieldVersionId } : {
      fieldVersionId, entry: { fieldVersionId, role: 'planned', status: 'pending', disputed: false,
        value: null, evidence: [], timepoint: '配制前', reference: '纯溶剂空白基准' },
    }),
  } }
  const newer = { ...f.quantity, version: 3, fieldVersionId: uuid(),
    definition: { ...f.quantity.definition, input: { kind: 'quantity', unit: 'g/L' } } }
  const base = '/records/' + original.recordId
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return list(current)
    if (path === base + '/revisions') return history(original, current)
    if (path === base + '/fields?version=2') return { ...receipt(current), definitions: [newer],
      bindings: { fields: [{ fieldVersionId: newer.fieldVersionId }] } }
    if (path === base + '/fields?version=1') return old
    if (request.method === 'POST') return receipt(saved)
    if (path === '/records/' + saved.recordId + '/revisions') return history(saved)
    if (path === '/records/' + saved.recordId + '/fields?version=1') return { ...receipt(saved),
      definitions: [f.quantity], bindings: { fields: [{ fieldVersionId }] } }
    throw new Error(path)
  })
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/不同单位的两个版本/))
  const view = within(screen.getByRole('region', { name: '计划详情' }))
  await view.findByText(/计划 · 数值 · g\/L · 字段第 3 版/)
  fireEvent.change(view.getByLabelText('记录版本'), { target: { value: '1' } })
  const oldUnit = /计划 · 数值 · mg\/mL · 字段第 2 版.*配制前.*纯溶剂空白基准/
  await view.findByText(oldUnit)
  expect(view.getByText('待确认 · 未填写')).toBeTruthy()
  const select = view.getByLabelText('复制目标浓度或配比')
  expect(within(select).queryByText('带入计划值')).toBeNull()
  fireEvent.change(select, { target: { value: 'blank' } })
  fireEvent.click(await button('复制为新计划'))
  await screen.findByText('新计划已保存并核对，未增加执行次数。')
  expect(h.writes().map(write => write.body)).toEqual([{ copyPlan: { ...receipt(original),
    fields: [{ fieldVersionId, includeProposed: false }] } }])
  expect(view.getByText(oldUnit)).toBeTruthy()
  expect(view.getByText('未填写')).toBeTruthy()
  expect(view.queryByText(/g\/L · 字段第 3 版/)).toBeNull()
})

test('completed registration requires a fresh review, saves once and excludes date and result cells from copies', async () => {
  const f = fixture()
  const original: RecordDetail = { ...plan(), body: '合成实验摘要', kind: 'experiment', execution: 'ended', runId: uuid() }
  const copy = { ...plan(), relatedIds: [original.recordId] }
  const completed = { ...receipt(original), runId: original.runId }
  const day = f.definitions.find(field => field.definition.role === 'actual')!
  const results = f.definitions.find(field => field.definition.role === 'result')!
  const fields = f.bindings.fields.map(slot => {
    const { fieldVersionId } = slot
    const common = { fieldVersionId, evidence: [], disputed: false, status: 'confirmed' }
    if (fieldVersionId === day.fieldVersionId) return { fieldVersionId, entry: { ...common,
      role: 'actual', timepoint: '封存完成时', value: { kind: 'datetime', raw: '2026-12-20' } } }
    if (fieldVersionId === results.fieldVersionId) return { fieldVersionId, entry: { ...common, role: 'result',
      value: { kind: 'table', rows: [[{ key: 'aliquot_label', value: { kind: 'text', raw: '合成样品七' } },
        { key: 'net_mass', value: { kind: 'quantity', raw: '18.20', unit: 'mg' } }]] } } }
    return slot
  })
  const bindings = { template: f.bindings.template, fields }
  let calls = 0
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return calls ? list(original) : list()
    if (request.method === 'POST') {
      if (++calls === 1) throw new SessionRequestError('NETWORK_INTERRUPTED')
      return calls === 2 ? completed : receipt(copy)
    }
    if (path === '/records/' + original.recordId + '/revisions') return history(original)
    if (path === '/records/' + original.recordId + '/fields?version=1') {
      return { ...receipt(original), bindings, definitions: f.definitions }
    }
    if (path === '/records/' + copy.recordId + '/revisions') return history(copy)
    if (path === '/records/' + copy.recordId + '/fields?version=1') return { ...receipt(copy),
      bindings: { fields: [fields.find(slot => slot.fieldVersionId === f.quantity.fieldVersionId)] },
      definitions: [f.quantity] }
    throw new Error(path)
  })
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/样品制备与分装/))
  fireEvent.click(await button('登记已完成实验'))
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  fill('实验摘要', original.body)
  fill('制备方法', '稀释定容')
  fill('制备完成时间', '2026-12-20')
  fill('目标浓度或配比', '0.00')
  fill('分装标签', '合成样品七')
  fill('实测净重', '18克')
  expect((await button('核对实验登记')).matches(':disabled')).toBe(true)
  fill('实测净重', '18.20')
  fireEvent.click(await button('核对实验登记'))
  const confirm = '确认登记并新增 1 次运行'
  expect((await button(confirm)).matches(':disabled')).toBe(true)
  expect(screen.getByRole('region', { name: '核对已完成实验' }).textContent).toContain('实测净重 18.20 mg')
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(await button('返回修改'))
  fireEvent.click(await button('核对实验登记'))
  const register = await button(confirm)
  expect(register.matches(':disabled')).toBe(true)
  expect(h.writes()).toHaveLength(0)
  fireEvent.click(screen.getByRole('checkbox'))
  act(() => { fireEvent.click(register); fireEvent.click(register) })
  fireEvent.click(await button('用原请求重试'))
  await screen.findByText('已完成实验登记并核对，新增 1 次运行。')
  expect(h.writes()).toHaveLength(2)
  expect(h.writes()[0]!.operationId).toBe(h.writes()[1]!.operationId)
  expect(h.writes()[0]!.body).toEqual({ record: { kind: 'experiment', execution: 'ended',
    confirmExecution: true, body: original.body }, bindings })
  expect(h.writes()[1]!.body).toEqual(h.writes()[0]!.body)
  expect(screen.queryByLabelText('复制制备完成时间')).toBeNull()
  expect(screen.queryByLabelText('复制分装明细表')).toBeNull()
  fill('复制目标浓度或配比', 'value')
  fireEvent.click(await button('复制为新计划'))
  await screen.findByText('新计划已保存并核对，未增加执行次数。')
  expect(h.writes()[2]!.body).toEqual({ copyPlan: { ...receipt(original),
    fields: [{ fieldVersionId: f.quantity.fieldVersionId, includeProposed: true }] } })
  const detail = screen.getByRole('region', { name: '计划详情' }).textContent
  expect(detail).toContain('0.00 mg/mL')
  expect(detail).not.toMatch(/合成实验摘要|合成样品七|18.20|稀释定容|2026-12-20/)
})

test('ending verification after a registration receipt refreshes the run list without a second write', async () => {
  const saved: RecordDetail = { ...plan(), body: '合成回读实验', kind: 'experiment', execution: 'ended', runId: uuid() }
  let registered = false
  const h = host(fixture(), async (path, request) => {
    if (path.startsWith('/catalog/records?')) return registered ? list(saved) : list()
    if (request.method === 'POST') {
      registered = true
      return { ...receipt(saved), runId: saved.runId }
    }
    if (path === '/records/' + saved.recordId + '/revisions') throw new SessionRequestError('NETWORK_INTERRUPTED')
    throw new Error(path)
  })
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/样品制备与分装/))
  fireEvent.click(await button('登记已完成实验'))
  fireEvent.change(screen.getByLabelText('实验摘要'), { target: { value: saved.body } })
  fireEvent.click(await button('核对实验登记'))
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(await button('确认登记并新增 1 次运行'))
  await screen.findByText(/已收到创建回执/)
  expect(screen.getByText('实验库执行次数 0')).toBeTruthy()
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(true)
  const before = h.transport.mock.calls.length
  fireEvent.click(await button('结束核对并刷新列表'))
  await screen.findByText('实验库执行次数 1')
  expect(screen.getByRole('button', { name: /合成回读实验/ })).toBeTruthy()
  expect(h.transport.mock.calls.slice(before).map(([path, request]) => [path, request.method]))
    .toEqual([[expect.stringMatching(/^\/catalog\/records\?/), 'GET']])
  expect(h.writes()).toHaveLength(1)
  expect(h.props.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('an experiment cannot bypass confirmation, reuse foreign handles or accept another run on read-back', async () => {
  const f = fixture(), original = { ...plan(), kind: 'experiment' as const, execution: 'ended' as const,
    runId: uuid(), body: '合成实验' }
  const h = host(f, async (_path, request) => request.method === 'POST'
    ? { ...receipt(original), runId: uuid() } : history(original))
  const template = await h.client.template(f.template.templateId, 3)
  const other = host(f, async () => list())
  expect(() => other.client.registerExperiment(template, original.body, new Map(), true)).toThrow('INVALID_INPUT')
  expect(() => h.client.registerExperiment(template, original.body, new Map(), false as true)).toThrow('INVALID_INPUT')
  const actual = f.definitions.find(field => field.definition.role === 'actual')!
  const answers = new Map([[actual.fieldVersionId, '2026-12-20']])
  expect(() => h.client.create(template, '', answers)).toThrow('INVALID_INPUT')
  expect(h.writes()).toHaveLength(0)
  const attempt = h.client.registerExperiment(template, original.body, answers, true)
  await expect(attempt.save()).rejects.toThrow('INVALID_RESPONSE')
  await expect(attempt.save()).rejects.toThrow('INVALID_RESPONSE')
  expect(h.writes()).toHaveLength(1)
})

test('G11-01 fields pin template units, add a free definition, replay an unknown patch and verify the exact revision', async () => {
  const f = fixture()
  const original = { ...plan(), body: '模板合成记录' }
  const updated = { ...original, version: 2, revisionId: uuid() }
  const base = '/records/' + original.recordId
  const next = { fieldId: uuid(), fieldVersionId: uuid(), version: 1, definition: {
    label: '合成备注', meaning: '条件说明', subject: '本次', method: '手填', role: 'planned' as const,
    input: { kind: 'text' as const },
  } }
  const patches: unknown[] = []
  let saved: BindingDetail | undefined
  let reads = 0
  const h = host(f, async (path, request, status) => {
    if (path.startsWith('/catalog/records?')) return list(saved ? updated : original)
    if (path === base + '/revisions') return saved ? history(original, updated) : history(original)
    if (path === base + '/fields?version=1') return { ...receipt(original), bindings: f.bindings, definitions: f.definitions }
    if (path === '/field-definitions' && request.method === 'POST' && status === 201) return next
    if (path === base && request.method === 'PATCH' && status === 200) {
      patches.push(structuredClone([request.operationId, request.body]))
      saved = { ...receipt(updated), definitions: [...f.definitions, next], bindings: structuredClone(request.body.bindings) }
      if (patches.length === 1) {
        request.body.bindings.fields.length = 0
        throw new Error('private failure')
      }
      return receipt(updated)
    }
    if (path === base + '/fields?version=2') return ++reads === 1 ? {} : saved
    throw new Error(path)
  })
  const { rerender } = render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/模板合成记录/))
  fireEvent.click(await button('编辑本条记录字段'))
  const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
  change('目标浓度或配比', '−0.10e+2')
  fireEvent.click(await button('新建自由字段'))
  change('字段名称', '合成备注')
  change('对象', '本次')
  change('含义', '条件说明')
  change('方法', '手填')
  fireEvent.click(await button('保存定义并添加到本条'))
  await screen.findByLabelText('合成备注')
  change('合成备注', '独立值')
  change('字段修改原因', '补充合成条件')
  fireEvent.click(await button('保存本条字段'))
  await button('用原请求核对字段')
  expect(screen.queryByText(/private failure/)).toBeNull()
  expect(screen.getByLabelText('合成备注').matches(':disabled')).toBe(true)
  rerender(<PlanDesk {...h.props} active={false} />)
  rerender(<PlanDesk {...h.props} />)
  fireEvent.click(await button('用原请求核对字段'))
  fireEvent.click(await button('重新读取已保存字段'))
  await screen.findByText('字段已保存并核对，第 2 版。')
  expect(patches).toHaveLength(2)
  expect(patches[0]).toEqual(patches[1])
  expect(h.writes().map(w => w.body)).toEqual([{ definition: next.definition }])
  expect(saved!.bindings!.template).toEqual(f.bindings.template)
  expect(saved!.bindings!.fields.slice(0, -1)).toEqual(f.bindings.fields.map(slot =>
    slot.fieldVersionId === f.quantity.fieldVersionId ? { ...slot, entry: { ...slot.entry,
      value: { kind: 'quantity', raw: '−0.10e+2', unit: 'mg/mL' } } } : slot))
  expect(saved!.bindings!.fields.at(-1)!.entry!.value).toEqual({ kind: 'text', raw: '独立值' })
  change('记录版本', '1')
  await screen.findByText('已确认 · 0.00 mg/mL')
  expect(screen.queryByRole('button', { name: '编辑本条记录字段' })).toBeNull()
  expect(screen.queryByText('合成备注')).toBeNull()
})

test('G11-01 table rows remain independent after remount, retain precise dates and source pins, clear explicitly', async () => {
  const f = fixture()
  const sourceId = uuid()
  const record = { ...plan(), body: '独立重复行', sourceRefs: [{ sourceId, version: 2 }] }
  const table = { fieldId: uuid(), fieldVersionId: uuid(), version: 1, definition: {
    label: '过程', meaning: '说明', subject: '记录', method: '手填', role: 'planned',
    input: { kind: 'table', columns: [{ key: 'when', label: '日期', input: { kind: 'datetime' } },
      { key: 'ref', label: '关联', input: { kind: 'reference' } }] },
  } }
  const raw = '2026-12-27T14:30:05.120+08:00'
  const entry = { fieldVersionId: table.fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
    evidence: record.sourceRefs, value: { kind: 'table', rows: [[{ key: 'when', value: { kind: 'datetime', raw } }]] } }
  const bindings = { fields: [{ fieldVersionId: table.fieldVersionId, entry }] }
  const writes: unknown[] = []
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return list(record)
    if (path.endsWith('/revisions')) return history(record)
    if (request.method === 'PATCH') {
      writes.push(request.body.bindings)
      throw new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false)
    }
    return { ...receipt(record), definitions: [table], bindings }
  })
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/独立重复行/))
  fireEvent.click(await button('编辑本条记录字段'))
  fireEvent.click(await button('取消字段编辑'))
  fireEvent.click(await button('编辑本条记录字段'))
  fireEvent.click(await button('过程添加一行'))
  const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
  change('字段修改原因', '增加行')
  change('过程第 2 行日期', '2026-02-31')
  expect((await button('保存本条字段')).matches(':disabled')).toBe(true)
  change('过程第 2 行日期', '2026-02-28')
  change('过程第 2 行关联', 'source/' + sourceId + '/2')
  fireEvent.click(await button('保存本条字段'))
  await screen.findByText(/原记录已变化/)
  expect(writes).toEqual([{ fields: [{ fieldVersionId: table.fieldVersionId, entry: { ...entry, value: { kind: 'table',
    rows: [...entry.value.rows, [{ key: 'when', value: { kind: 'datetime', raw: '2026-02-28' } },
      { key: 'ref', value: { kind: 'reference', raw: { kind: 'source', id: sourceId, version: 2 } } }]] } } }] }])
  fireEvent.click(await button('移除过程第 1 行'))
  expect((screen.getByLabelText('过程第 1 行日期') as HTMLInputElement).value).toBe('2026-02-28')
  fireEvent.click(await button('清空过程值'))
  const stale = await button('保存本条字段')
  expect(stale.matches(':disabled')).toBe(true)
  fireEvent.click(stale)
  expect(writes).toHaveLength(1)
  // A known-stale draft cannot issue a second PATCH. Start again from the
  // unchanged fixture to check the exact payload of an explicit clear.
  fireEvent.click(await button('取消字段编辑'))
  fireEvent.click(await button('编辑本条记录字段'))
  change('字段修改原因', '清空过程')
  fireEvent.click(await button('清空过程值'))
  fireEvent.click(await button('保存本条字段'))
  await screen.findByText(/原记录已变化/)
  expect(writes[1]).toEqual({ fields: [{ fieldVersionId: table.fieldVersionId }] })
  fireEvent.click(await button('还原过程'))
  expect((screen.getByLabelText('过程第 1 行日期') as HTMLInputElement).value).toBe(raw)
})

test('G11-07 hidden PATCH can retry before late response, G11-03 abandonment requires explicit discard', async () => {
  const f = fixture()
  const original = { ...plan(), body: '延迟回执' }
  const updated = { ...original, version: 2, revisionId: uuid() }
  const jobs: { resolve: (v: unknown) => void, reject: (e: Error) => void }[] = []
  const writes: unknown[] = []
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return list(original)
    if (path.endsWith('/revisions')) return history(original)
    if (request.method === 'PATCH') {
      writes.push([request.operationId, request.body])
      return new Promise((resolve, reject) => jobs.push({ resolve, reject }))
    }
    return { ...receipt(original), definitions: f.definitions, bindings: f.bindings }
  })
  const { rerender } = render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/延迟回执/))
  fireEvent.click(await button('编辑本条记录字段'))
  fireEvent.click(await button('清空目标浓度或配比值'))
  fireEvent.change(screen.getByLabelText('字段修改原因'), { target: { value: '检查' } })
  fireEvent.click(await button('保存本条字段'))
  expect(writes).toHaveLength(1)
  rerender(<PlanDesk {...h.props} active={false} />)
  rerender(<PlanDesk {...h.props} />)
  fireEvent.click(await button('用原请求核对字段'))
  expect(writes).toEqual([writes[0], writes[0]])
  await act(async () => { jobs[0]!.resolve(receipt(updated)) })
  expect(screen.queryByRole('button', { name: '用原请求核对字段' })).toBeNull()
  expect(screen.getByLabelText('字段修改原因').matches(':disabled')).toBe(true)
  await act(async () => { jobs[1]!.reject(new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false)) })
  await button('用原请求核对字段')
  expect(screen.getByLabelText('字段修改原因').matches(':disabled')).toBe(true)
  fireEvent.click(await button('放弃本次核对'))
  fireEvent.click(await button('继续核对'))
  fireEvent.click(await button('放弃本次核对'))
  fireEvent.click(await button('确认放弃并刷新列表'))
  await waitFor(() => expect(screen.getByRole('button', { name: '刷新列表' }).matches(':disabled')).toBe(false))
  expect(screen.queryByLabelText('字段修改原因')).toBeNull()
  expect(writes).toHaveLength(2)
})

test('B06 AC05 rechecks the current version before discarding a local choice and never writes a no-op', async () => {
  const f = fixture()
  const original = { ...plan(), body: '并发修改合成浓度' }
  const first = { ...original, revisionId: uuid(), version: 2 }
  const next = { ...original, revisionId: uuid(), version: 3 }
  const historyRows = [original]
  let writes = 0
  const h = host(f, async (path, request) => {
    if (path.startsWith('/catalog/records?')) return list(historyRows.at(-1)!)
    if (path.endsWith('/revisions')) return history(...historyRows)
    if (request.method === 'PATCH') {
      writes++
      historyRows.push(first)
      throw new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false)
    }
    const version = Number(path.split('version=')[1])
    const row = historyRows[version - 1]!
    const fields = f.bindings.fields.map(slot => slot.fieldVersionId === f.quantity.fieldVersionId ?
      { fieldVersionId: slot.fieldVersionId, entry: plannedEntry(f.quantity, ['0.00', '1.25', '3.75'][version - 1]!) } : slot)
    return { ...receipt(row), definitions: f.definitions, bindings: { ...f.bindings, fields } }
  })
  render(<PlanDesk {...h.props} />)
  fireEvent.click(await button(/并发修改合成浓度/))
  fireEvent.click(await button('编辑本条记录字段'))
  fireEvent.change(screen.getByLabelText(f.quantity.definition.label), { target: { value: '2.50' } })
  fireEvent.change(screen.getByLabelText('字段修改原因'), { target: { value: '核对浓度' } })
  fireEvent.click(await button('保存本条字段'))
  fireEvent.click(await button('对比最新字段'))
  fireEvent.click(await screen.findByRole('radio', { name: '采用当前' }))
  historyRows.push(next)
  fireEvent.click(await button('确认采用当前版本'))
  await screen.findByText(/对比后又有新修订/)
  expect((screen.getByLabelText(f.quantity.definition.label) as HTMLInputElement).value).toBe('2.50')
  fireEvent.click(await button('对比最新字段'))
  const side = await screen.findByRole('radio', { name: '采用当前' })
  expect((side as HTMLInputElement).checked).toBe(false)
  fireEvent.click(side)
  fireEvent.click(await button('确认采用当前版本'))
  await screen.findByText('已采用当前版本，未新增修订，第 3 版。')
  await screen.findByText('已确认 · 3.75 mg/mL')
  expect(writes).toBe(1)
  expect(screen.queryByRole('button', { name: '撤销本次字段合并' })).toBeNull()
  fireEvent.click(await button('撤回选择并继续编辑草稿'))
  expect((screen.getByLabelText(f.quantity.definition.label) as HTMLInputElement).value).toBe('2.50')
  expect((screen.getByLabelText('字段修改原因') as HTMLInputElement).value).toBe('核对浓度')
  expect((await button('保存本条字段')).matches(':disabled')).toBe(true)
  fireEvent.click(await button('对比最新字段'))
  const review = await screen.findByRole('region', { name: '核对字段冲突' })
  expect(review.textContent).toContain('3.75 mg/mL')
  expect(writes).toBe(1)
})

test('B06 AC05 preserves unedited peer values and refuses to reinterpret local quantities or evidence', () => {
  const f = fixture()
  const record = plan()
  const before = { record, detail: { ...receipt(record), bindings: f.bindings, definitions: f.definitions }, template: f.template }
  const draft = fieldSlots(before)
  const pos = f.definitions.indexOf(f.quantity)
  draft[pos] = { field: f.quantity, entry: plannedEntry(f.quantity, '2.50')! }
  const current = structuredClone(before)
  current.record.version = current.detail.version = 2
  current.record.revisionId = current.detail.revisionId = uuid()
  const other = f.definitions.indexOf(f.choice)
  current.detail.bindings.fields[other] = { fieldVersionId: f.choice.fieldVersionId }
  const result = compareFields(before, draft, current)!.resolve(new Map())!
  expect(result.changed).toBe(true)
  expect(result.slots[pos]!.field).toBe(current.detail.definitions[pos])
  expect(result.slots[other]!.entry).toBeUndefined()
  expect(result.slots[pos]!.entry).toEqual(draft[pos]!.entry)
  const changed = structuredClone(current)
  changed.detail.definitions[pos]!.definition.input = { kind: 'quantity', unit: 'g/L' }
  expect(compareFields(before, draft, changed)).toBeUndefined()
  current.detail.bindings.fields[pos]!.entry!.evidence = [{ sourceId: uuid(), version: 1 }]
  expect(compareFields(before, draft, current)).toBeUndefined()
})

test('B06 AC05 a newly dependent revision rejects the first undo without claiming a lost receipt was refused', () => {
  const path = '/revisions/' + uuid() + '/undo'
  const conflict = new Response(null, { status: 409 })
  const stale = { error: { code: 'STALE_PREVIEW', retryable: false } }
  expect(responseError(conflict, stale, path).written).toBe(false)
  expect(responseError(conflict, stale, path + '/impact').written).toBe('unknown')
  expect(responseError(conflict, { error: { code: 'STALE_PREVIEW' } }, path).written).toBe('unknown')
})

test('B06 AC05 compensates only untouched bindings over a later body edit and pins the reviewed head on retry', async () => {
  const f = fixture()
  const v1 = { ...plan(), body: '并发计划' }
  const v2 = { ...v1, version: 2, revisionId: uuid() }
  const v3 = { ...v2, version: 3, revisionId: uuid(), body: '后续正文' }
  const v4 = { ...v3, version: 4, revisionId: uuid() }
  const revised = structuredClone(f.bindings)
  revised.fields[f.definitions.indexOf(f.quantity)]!.entry = plannedEntry(f.quantity, '2.50')!
  const rows = [v1, v2, v3]
  const impact = { targets: [{ id: v1.recordId, baseVersion: 3 }], references: [], later: [v1.recordId],
    preview: '1'.repeat(64), blocked: null, compensationRequired: true }
  let changed = true
  let reads = 0
  const commands: unknown[] = []
  const h = host(f, async (path, request, expected) => {
    if (path.startsWith('/catalog/records?')) return list(v3)
    if (path.endsWith('/revisions')) return history(...rows)
    if (path.endsWith('/impact')) return impact
    if (path === '/revisions/' + v2.revisionId + '/undo' && request.method === 'POST') {
      commands.push({ key: request.operationId, body: request.body, expected })
      if (commands.length === 1) throw new SessionRequestError('NETWORK_INTERRUPTED')
      rows.push(v4)
      return { ...impact, items: [receipt(v4)] }
    }
    const version = Number(path.split('version=')[1])
    if (version === 4 && !reads++) throw new Error('read interrupted')
    return { ...receipt(rows[version - 1]!), definitions: f.definitions,
      bindings: version === 2 || (version === 3 && !changed) ? revised : f.bindings }
  })
  const signal = new AbortController().signal
  const listed = await h.client.list()
  const versions = await h.client.history(listed.items[0]!)
  const before = await h.client.view(versions[0]!)
  const merged = await h.client.view(versions[1]!)
  const review = () => h.client.fields.reviewUndo(merged, before, signal)
  await expect(review()).rejects.toThrow('STALE_PREVIEW')
  changed = false
  const current = await review()
  expect(current.compensation).toBe(true)
  expect(() => current.prepare('仅撤销字段', false)).toThrow('INVALID_INPUT')
  const attempt = current.prepare('仅撤销字段', true)
  await expect(attempt.save(signal)).rejects.toThrow('NETWORK_INTERRUPTED')
  await expect(attempt.save(signal)).rejects.toThrow('read interrupted')
  expect(attempt.confirmed).toBe(true)
  const result = await attempt.save(signal)
  expect(commands).toHaveLength(2)
  expect(commands[1]).toEqual(commands[0])
  expect(commands[0]).toMatchObject({ expected: 200, body: { baseVersion: 3, preview: impact.preview,
    reason: '仅撤销字段', confirmCompensation: true } })
  expect(result.saved.record).toEqual(v4)
  expect(result.saved.detail.bindings).toEqual(f.bindings)
})

async function fieldDesk() {
  const f = fixture()
  const rows = [{ ...plan(), body: '并发计划' }]
  const bindings: NonNullable<BindingDetail['bindings']>[] = [f.bindings]
  const writes: string[] = []
  const head = () => rows.at(-1)!
  const advance = (fields: NonNullable<BindingDetail['bindings']>, body = head().body) => {
    rows.push({ ...head(), version: rows.length + 1, revisionId: uuid(), body })
    bindings.push(fields)
    return receipt(head())
  }
  function peer(raw?: string) {
    const next = structuredClone(bindings.at(-1)!)
    if (raw) next.fields[f.definitions.indexOf(f.quantity)]!.entry = plannedEntry(f.quantity, raw)!
    advance(next, raw ? head().body : '后续正文')
  }
  const h = host(f, async (path, req) => {
    if (path.startsWith('/catalog/records?')) return list(head())
    if (path.endsWith('/revisions')) return history(...rows)
    if (req.method === 'PATCH') {
      writes.push('patch v' + req.body.baseVersion)
      if (req.body.baseVersion !== head().version) {
        throw new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false)
      }
      return advance(req.body.bindings)
    }
    if (path.startsWith('/revisions/')) {
      const impact = { targets: [{ id: head().recordId, baseVersion: head().version }], references: [],
        preview: '1'.repeat(64), later: rows.length > 3 ? [head().recordId] : [],
        blocked: null, compensationRequired: rows.length > 3 }
      if (path.endsWith('/impact')) return impact
      if (path.endsWith('/undo') && req.method === 'POST') {
        writes.push('undo')
        return { ...impact, items: [advance(bindings[1]!)] }
      }
    }
    const index = Number(path.split('version=')[1]) - 1
    return { ...receipt(rows[index]!), bindings: bindings[index], definitions: f.definitions }
  })
  const { rerender } = render(<PlanDesk {...h.props} />)
  async function edit(raw: string) {
    fireEvent.click(await button('编辑本条记录字段'))
    fireEvent.change(screen.getByLabelText(f.quantity.definition.label), { target: { value: raw } })
    fireEvent.change(screen.getByLabelText('字段修改原因'), { target: { value: '核对浓度' } })
  }
  fireEvent.click(await button(/并发计划/))
  await edit('2.50')
  async function conflict() {
    peer('1.25')
    fireEvent.click(await button('保存本条字段'))
    fireEvent.click(await button('对比最新字段'))
    fireEvent.click(await screen.findByRole('radio', { name: '保留本机' }))
  }
  async function merge() {
    await conflict()
    fireEvent.click(await button('确认合并并保存'))
    await waitFor(() => expect(screen.getByRole('button', { name: '撤销本次字段合并' }).matches(':enabled')).toBe(true))
  }
  return { ...h, edit, conflict, merge, peer, mutations: writes, rerender }
}

test.each(['save', 'merge', 'undo'])('B06 AC05 keeps the verified %s receipt across interrupted list refresh', async action => {
  const h = await fieldDesk()
  let trigger = '保存本条字段'
  let expected = '字段已保存并核对，第 2 版。'
  const writes = ['patch v1']
  if (action === 'merge') {
    await h.conflict()
    trigger = '确认合并并保存'
    expected = '字段已保存并核对，第 3 版。'
    writes.push('patch v2')
  } else if (action === 'undo') {
    await h.merge()
    fireEvent.click(await button('撤销本次字段合并'))
    fireEvent.change(await screen.findByLabelText('撤销原因'), { target: { value: '保留另一端的浓度' } })
    trigger = '确认撤销字段合并'
    expected = '字段合并已撤销并核对，第 4 版。'
    writes.push('patch v2', 'undo')
  }
  const reads = vi.spyOn(h.client, 'list').mockImplementationOnce((_after, signal) =>
    new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))))
    .mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(await button(trigger))
  await screen.findByText('正在刷新列表…')
  expect(screen.getByText(expected)).toBeTruthy()
  h.rerender(<PlanDesk {...h.props} active={false} />)
  h.rerender(<PlanDesk {...h.props} />)
  await screen.findByText('部分列表读取失败，请刷新列表。')
  expect(screen.getByText(expected)).toBeTruthy()
  expect(reads).toHaveBeenCalledTimes(2)
  fireEvent.click(await button('刷新列表'))
  await button(/并发计划/)
  expect(h.mutations).toEqual(writes)
})

test('B06 AC05 a later ordinary field save retires the merge even when it kept the same record ID', async () => {
  const h = await fieldDesk()
  await h.merge()
  await h.edit('4.50')
  fireEvent.click(await button('保存本条字段'))
  await screen.findByText('字段已保存并核对，第 4 版。')
  expect(screen.queryByRole('button', { name: '撤销本次字段合并' })).toBeNull()
  expect(h.mutations).toEqual(['patch v1', 'patch v2', 'patch v3'])
})

test('B06 AC05 later body edits allow compensation but changed bindings hide the action on reopening', async () => {
  const h = await fieldDesk()
  await h.merge()
  async function reopen() {
    fireEvent.click(await button('刷新列表'))
    await waitFor(() => expect(screen.getByRole('button', { name: /后续正文/ }).matches(':enabled')).toBe(true))
    fireEvent.click(await button(/后续正文/))
    await button('编辑本条记录字段')
  }
  h.peer()
  await reopen()
  fireEvent.click(await button('撤销本次字段合并'))
  await screen.findByText(/当前已到第 4 版/)
  expect((await button('确认撤销字段合并')).matches(':disabled')).toBe(true)
  fireEvent.click(await button('取消撤销'))
  h.peer('5.00')
  await reopen()
  await screen.findByText('已确认 · 5.00 mg/mL')
  expect(screen.queryByRole('button', { name: '撤销本次字段合并' })).toBeNull()
  expect(h.mutations).toEqual(['patch v1', 'patch v2'])
})

test('B06 AC05 a second refusal drops the old decision and requires another comparison', async () => {
  const h = await fieldDesk()
  await h.conflict()
  h.peer('4.25')
  fireEvent.click(await button('确认合并并保存'))
  await screen.findByText(/原记录已变化/)
  expect((await button('保存本条字段')).matches(':disabled')).toBe(true)
  fireEvent.click(await button('对比最新字段'))
  const review = await screen.findByRole('region', { name: '核对字段冲突' })
  expect(review.textContent).toContain('4.25 mg/mL')
  expect(review.textContent).toContain('2.50 mg/mL')
  expect((await button('确认合并并保存')).matches(':disabled')).toBe(true)
  expect(h.mutations).toEqual(['patch v1', 'patch v2'])
})

test('B06 AC05 undo preview includes a previous-only value and a new empty definition without sending', () => {
  const f = fixture()
  const v1 = plan()
  const v2 = { ...v1, revisionId: uuid(), version: 2 }
  const prepare = vi.fn<UndoCheck['prepare']>()
  const previous = { record: v1, detail: { ...receipt(v1), definitions: [f.quantity],
    bindings: { fields: [f.bindings.fields[f.definitions.indexOf(f.quantity)]!] } } }
  const merged = { record: v2, detail: { ...receipt(v2), definitions: [f.choice],
    bindings: { fields: [{ fieldVersionId: f.choice.fieldVersionId }] } } }
  const cancel = vi.fn()
  render(<FieldMergeUndo previous={previous} merged={merged} enabled onCancel={cancel}
    review={{ version: 2, compensation: false, references: 0, prepare }}
    onSaved={vi.fn()} onDiscard={vi.fn()} onLock={vi.fn()} />)
  const old = screen.getByText(f.quantity.definition.label).parentElement!
  expect(within(old).getByText(/合并后\s+未关联此字段/)).toBeTruthy()
  expect(within(old).getByText(/将恢复\s+已确认 · 0.00 mg\/mL/)).toBeTruthy()
  const added = screen.getByText(f.choice.definition.label).parentElement!
  expect(within(added).getByText(/合并后\s+未填写/)).toBeTruthy()
  expect(within(added).getByText(/将恢复\s+未关联此字段/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '取消撤销' }))
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(prepare).not.toHaveBeenCalled()
})
