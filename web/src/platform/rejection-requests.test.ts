import { expect, test, vi } from 'vitest'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { RejectionReceipt, RejectSuggestion } from '../../../contracts/review-rejections.ts'
import { rejectionRequests } from './rejection-requests.ts'

const id = () => crypto.randomUUID()
const signal = new AbortController().signal
const invalid = { code: 'INVALID_INPUT', written: false }
const unexpected = { code: 'INVALID_RESPONSE', written: 'unknown' }
const recordedAt = '2026-12-28T12:00:00.000Z'
const reversal = { reason: '重新核对原文', recordedAt: '2026-12-28T12:00:01.000Z' }

function setup() {
  const { request: scope, result } = modelExample()
  const suggestion = result.suggestions[0]!
  const job = { jobId: id(), modelId: scope.modelId, elapsedMs: 1, status: 'succeeded', failure: null } as const
  const decision: RejectSuggestion['decision'] = { suggestionId: suggestion.id, confirmed: true, reason: '与原文不符' }
  const undo = { confirmed: true, reason: reversal.reason } as const
  const row: RejectionReceipt = {
    rejectionId: id(), reason: decision.reason, recordedAt, reversal: null,
    origin: { jobId: job.jobId, suggestionId: suggestion.id },
    basis: { sourceRefs: suggestion.sourceRefs, targetRef: suggestion.targetRef! },
  }
  const send = vi.fn<Parameters<typeof rejectionRequests>[0]>()
  const client = rejectionRequests(send)
  const op = id()
  const reject = (life = signal) => client.rejectSuggestion(job, scope, decision, op, life)
  return { client, send, job, scope, decision, undo, row, op, reject }
}

test('拒绝只提交原范围和决定，丢回执时同键重试，以发送时的定位和目标版本核对', async () => {
  const { send, job, scope, decision, op, row, reject } = setup()
  const body = structuredClone({ scope, decision })
  send.mockRejectedValueOnce(new Error('断线')).mockResolvedValueOnce(row)
  await expect(reject()).rejects.toThrow('断线')
  const pending = reject()
  decision.reason = '改写'
  scope.sourceRefs.length = 0
  scope.targetVersions[0]!.version++
  await expect(pending).resolves.toEqual(row)
  expect(send.mock.calls).toHaveLength(2)
  expect(send.mock.calls[0]).toStrictEqual(['/ai/jobs/' + job.jobId + '/reject',
    { method: 'POST', operationId: op, body, signal }, 200])
  expect(send.mock.calls[1]).toStrictEqual(send.mock.calls[0])
})

test('可拒绝未指定目标的建议，区域依据只能取原选区', async () => {
  const { send, scope, row, reject } = setup()
  const source = { sourceId: id(), version: 1, locator: { kind: 'region' as const, page: 1, x: 0, y: 0, w: 0.5, h: 1 } }
  scope.sourceRefs = [source]
  scope.targetVersions = []
  const receipt = { ...row, basis: { sourceRefs: [source], targetRef: null } }
  const larger = { ...source, locator: { ...source.locator, w: 1 } }
  send.mockResolvedValueOnce({ ...row, basis: { sourceRefs: [source], targetRef: row.basis.targetRef } })
    .mockResolvedValueOnce({ ...row, basis: { sourceRefs: [larger], targetRef: null } })
    .mockResolvedValueOnce(receipt)
  await expect(reject()).rejects.toMatchObject(unexpected)
  await expect(reject()).rejects.toMatchObject(unexpected)
  await expect(reject()).resolves.toEqual(receipt)
})

test('理由、确认、操作号、任务或范围不合法时三个入口均不发请求', async () => {
  const { client, send, job, scope, decision, undo, op, row } = setup()
  for (const change of [
    { confirmed: false }, { reason: ' ' }, { reason: '\u0000' }, { reason: '\ud800' }, { reason: '字'.repeat(2001) },
    { value: '覆盖值' }, { basis: row.basis }, { origin: row.origin },
  ]) {
    await expect(client.rejectSuggestion(job, scope, { ...decision, ...change } as typeof decision, op, signal))
      .rejects.toMatchObject(invalid)
    await expect(client.undoRejection(row.rejectionId, { ...undo, ...change } as typeof undo, op, signal))
      .rejects.toMatchObject(invalid)
  }
  const reject = client.rejectSuggestion
  await expect(reject({ ...job, status: 'running' }, scope, decision, op, signal)).rejects.toMatchObject(invalid)
  await expect(reject(job, { ...scope, modelId: 'another' }, decision, op, signal)).rejects.toMatchObject(invalid)
  await expect(reject(job, { ...scope, sourceRefs: [] }, decision, op, signal)).rejects.toMatchObject(invalid)
  await expect(reject(job, scope, decision, '', signal)).rejects.toMatchObject(invalid)
  await expect(client.undoRejection('../undo', undo, op, signal)).rejects.toMatchObject(invalid)
  await expect(client.undoRejection(row.rejectionId, undo, '', signal)).rejects.toMatchObject(invalid)
  await expect(client.rejectionHistory({ before: '' }, signal)).rejects.toMatchObject(invalid)
  await expect(client.rejectionHistory({ before: op, ...{ scope } }, signal)).rejects.toMatchObject(invalid)
  expect(send).not.toHaveBeenCalled()
})

test('拒绝错任务、错建议、错版、越界、重复依据及泄露模型内容的回执', async () => {
  const { send, reject, row } = setup()
  const { origin, basis } = row
  const source = basis.sourceRefs[0]!
  for (const change of [
    { origin: null }, { origin: { ...origin, jobId: id() } }, { origin: { ...origin, suggestionId: id() } },
    { reason: '其他理由' }, { reversal }, { transcript: '模型原文' }, { basis: { ...basis, value: '不应回显' } },
    { basis: { ...basis, targetRef: { ...basis.targetRef, version: 4 } } },
    { basis: { ...basis, targetRef: { ...basis.targetRef, recordId: id() } } },
    ...[[source, source], [{ ...source, version: 3 }], [{ ...source, sourceId: id() }],
      [source, { ...source, locator: { kind: 'text', start: 1, end: 3 } }]]
      .map(sourceRefs => ({ basis: { ...basis, sourceRefs } })),
  ]) {
    send.mockResolvedValueOnce({ ...row, ...change })
    await expect(reject()).rejects.toMatchObject(unexpected)
  }
})

test('恢复后的无任务历史可独立撤销，同键重试且不得替换原依据、理由或时间', async () => {
  const { client, send, undo, op, row } = setup()
  row.origin = null
  const reversed = structuredClone({ ...row, reversal })
  send.mockResolvedValueOnce({ items: [row], next: null })
  const history = await client.rejectionHistory({}, signal)
  const { rejectionId } = history.items[0]!
  history.items[0]!.reason = '本地改动'
  const reverse = () => client.undoRejection(rejectionId, undo, op, signal)
  for (const change of [
    { rejectionId: id() }, { reversal: null }, { reversal: { ...reversal, reason: '其他原因' } },
    { reversal: { ...reversal, recordedAt: '2026-12-28T11:59:59.999Z' } },
    { reason: '本地改动' }, { basis: { ...row.basis, targetRef: null } },
    { recordedAt: '2026-12-28T11:00:00.000Z' }, { origin: { jobId: id(), suggestionId: id() } },
  ]) {
    send.mockResolvedValueOnce({ ...reversed, ...change })
    await expect(reverse()).rejects.toMatchObject(unexpected)
  }
  send.mockRejectedValueOnce(new Error('断线')).mockResolvedValueOnce(reversed)
  await expect(reverse()).rejects.toThrow('断线')
  await expect(reverse()).resolves.toEqual(reversed)
  expect(send.mock.calls.at(-1)).toStrictEqual(['/review/rejections/' + rejectionId + '/undo',
    { method: 'POST', signal, operationId: op, body: undo }, 200])
  expect(send.mock.calls.at(-1)).toStrictEqual(send.mock.calls.at(-2))
})

test('历史分页不带操作号，拒绝重叠页、倒退游标、额外内容与无效时间', async () => {
  const { client, send, row } = setup()
  const items = Array.from({ length: 20 }, () => ({ ...row, rejectionId: id(), origin: null }))
  const before = items.at(-1)!.rejectionId
  send.mockResolvedValueOnce({ items, next: before })
  await expect(client.rejectionHistory({}, signal)).resolves.toEqual({ items, next: before })
  for (const page of [
    { items: [row, row] }, { items: [items[0]] }, { items: [items.at(-1)] }, { items: [...items, row] },
    { items: [row], next: id() }, { items: [], next: before }, { items: [row], scope: {} },
    { items: [{ ...row, recordedAt: '2026-02-30T00:00:00.000Z' }] },
    { items: [{ ...row, recordedAt: reversal.recordedAt }] }, { items: [{ ...row, context: '私密上下文' }] },
  ]) {
    send.mockResolvedValueOnce({ next: null, ...page })
    await expect(client.rejectionHistory({ before }, signal)).rejects.toMatchObject(unexpected)
  }
  const last = { items: [{ ...row, reversal }], next: null }
  send.mockResolvedValueOnce(last)
  await expect(client.rejectionHistory({ before }, signal)).resolves.toEqual(last)
  expect(send.mock.calls.at(-1)).toStrictEqual(['/review/rejections/history',
    { method: 'POST', signal, body: { before } }, 200])
})

test('取消后忽略迟到的回执和历史，不继续发送', async () => {
  const { client, send, row, reject, op, undo } = setup()
  const life = new AbortController()
  send.mockResolvedValueOnce(row).mockResolvedValueOnce({ items: [row], next: null })
    .mockResolvedValueOnce({ ...row, reversal })
  const pending = [reject(life.signal), client.rejectionHistory({}, life.signal),
    client.undoRejection(row.rejectionId, undo, op, life.signal)]
  life.abort()
  for (const promise of pending) await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  await expect(reject(life.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(send).toHaveBeenCalledTimes(3)
})
