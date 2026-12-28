import { expect, test, vi } from 'vitest'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { FieldCorrection } from '../../../contracts/review-adoption.ts'
import { adoptionRequests } from './adoption-requests.ts'
import { SessionRequestError } from './request-error.ts'

const id = () => crypto.randomUUID()
const signal = new AbortController().signal
function setup() {
  const { request, result } = modelExample()
  const job = { jobId: id(), modelId: request.modelId, status: 'succeeded', elapsedMs: 2, failure: null } as const
  const decision = { suggestionId: result.suggestions[0]!.id, fieldVersionId: id(), action: 'accept', reason: '逐字核对' } as const
  const prior = request.targetVersions[0]!
  const saved = { recordId: prior.recordId, revisionId: id(), version: prior.version + 1 }
  const undone = { ...saved, revisionId: id(), version: saved.version + 1 }
  const impact = { targets: [{ id: saved.recordId, baseVersion: saved.version }], preview: '3'.repeat(64),
    references: [], later: [], blocked: null, compensationRequired: false }
  const send = vi.fn<Parameters<typeof adoptionRequests>[0]>()
  const client = adoptionRequests(send)
  const key = id()
  const save = () => client.adopt(job, request, decision, key, signal)
  return { save, client, job, request, decision, prior, saved, undone, impact, send, key }
}

function correction() {
  const input = setup()
  const decision: FieldCorrection['decision'] = {
    ...input.decision, action: 'correct', raw: '0.00', reason: '核对原页，时点更正为零', confirmed: true,
  }
  const write = (life = signal) => input.client.correct(input.job, input.request, decision, input.key, life)
  return { ...input, decision, write }
}

test('人工更正要求单条目标、完整原文和明确确认，不能夹带单位、角色或依据', async () => {
  const { client, job, request, decision, key, send } = correction()
  for (const change of [
    { action: 'accept' }, { confirmed: false }, { confirmed: undefined }, { suggestionId: '' }, { fieldVersionId: '' },
    { raw: '' }, { raw: '  ' }, { raw: '\u0000' }, { raw: '字'.repeat(4097) },
    { reason: '  ' }, { reason: '\ud800' }, { reason: '字'.repeat(4001) },
    { unit: 's' }, { role: 'plan' }, { evidence: request.sourceRefs }, { value: '另一个值' },
  ]) {
    await expect(client.correct(job, request, { ...decision, ...change } as typeof decision, key, signal))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  for (const scope of [
    { ...request, targetVersions: [] }, { ...request, sourceRefs: [] }, { ...request, modelId: 'another' },
    { ...request, targetVersions: [...request.targetVersions, { recordId: id(), version: 1 }] },
  ]) {
    await expect(client.correct(job, scope, decision, key, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  await expect(client.correct({ ...job, status: 'running' }, request, decision, key, signal))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(client.correct(job, request, decision, '', signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(send).not.toHaveBeenCalled()
})

test('人工更正只接受原目标下一版，冲突、旧版、跳版与跨记录回执均不授权撤销', async () => {
  const { client, write, send, prior, saved } = correction()
  const conflict = new SessionRequestError('VERSION_CONFLICT', 409)
  send.mockRejectedValueOnce(conflict)
  await expect(write()).rejects.toBe(conflict)
  for (const bad of [
    { ...saved, version: prior.version }, { ...saved, version: prior.version - 1 },
    { ...saved, version: saved.version + 1 }, { ...saved, recordId: id() }, { ...saved, revisionId: '' },
  ]) {
    send.mockResolvedValueOnce(bad)
    await expect(write()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(client.undoAdoption(bad, id(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  expect(send).toHaveBeenCalledTimes(6)
})

test('人工更正同键重试，只有本会话原始回执可按人工更正理由撤销一次', async () => {
  const { client, job, request, decision, key, send, write, saved, impact, undone } = correction()
  send.mockRejectedValueOnce(new Error('回执丢失')).mockResolvedValueOnce(saved)
    .mockResolvedValueOnce(impact).mockResolvedValueOnce({ ...impact, items: [undone] })
  await expect(write()).rejects.toThrow('回执丢失')
  await expect(client.undoAdoption(saved, id(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  const body = structuredClone({ scope: request, decision })
  const pending = write()
  decision.raw = '改写'
  request.targetVersions[0]!.version++
  const receipt = await pending
  expect(receipt).toBe(saved)
  expect(send.mock.calls[0]).toStrictEqual(send.mock.calls[1])
  expect(send.mock.calls[1]).toEqual(['/ai/jobs/' + job.jobId + '/correct',
    { method: 'POST', operationId: key, body, signal }, 200])
  const op = id()
  await expect(adoptionRequests(send).undoAdoption(receipt, op, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(client.undoAdoption({ ...receipt }, op, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(client.undoAdoption(receipt, op, signal)).resolves.toEqual(undone)
  expect(send.mock.calls[3]).toEqual(['/revisions/' + saved.revisionId + '/undo', {
    signal, operationId: op, method: 'POST',
    body: { baseVersion: saved.version, preview: impact.preview, reason: '撤销本次人工更正' },
  }, 200])
  await expect(client.undoAdoption(receipt, op, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(send).toHaveBeenCalledTimes(4)
})

test('取消人工更正后，迟到的服务回执不能授权撤销', async () => {
  const { client, send, write, saved } = correction()
  const life = new AbortController()
  send.mockResolvedValueOnce(saved)
  const pending = write(life.signal)
  life.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(write(life.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(client.undoAdoption(saved, id(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(send).toHaveBeenCalledOnce()
})

test('批量选择不能传入数值、重复建议或字段，且只能确认同一条目标记录', async () => {
  const { client, job, request, decision, send, key } = setup()
  const first = { suggestionId: decision.suggestionId, fieldVersionId: decision.fieldVersionId }
  const second = { suggestionId: id(), fieldVersionId: id() }
  const batch = { choices: [first, second], reason: '核对时点与时长', confirmed: true as const }
  for (const changes of [
    { choices: [first] }, { reason: '   ' }, { reason: '\u0000' }, { confirmed: false },
    { choices: [{ ...first, value: '另一个值' }, second] },
    { choices: [first, { ...second, suggestionId: first.suggestionId }] },
    { choices: [first, { ...second, fieldVersionId: first.fieldVersionId }] },
    { choices: Array.from({ length: 17 }, () => ({ suggestionId: id(), fieldVersionId: id() })) },
  ]) {
    await expect(client.adoptBatch(job, request, { ...batch, ...changes } as typeof batch, key, signal))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  await expect(client.adoptBatch(job, { ...request, targetVersions: [] }, batch, key, signal))
    .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(send).not.toHaveBeenCalled()
})

test('一次批量采纳只接受一份新版本回执，同版旧值不能授权撤销', async () => {
  const { client, job, request, saved, undone, impact, send, key } = setup()
  const choices = modelExample().result.suggestions.slice(0, 2).map(row => ({ suggestionId: row.id, fieldVersionId: id() }))
  const batch = { choices, reason: '逐项核对', confirmed: true as const }
  send.mockResolvedValueOnce({ ...saved, version: saved.version - 1 }).mockResolvedValueOnce(saved)
    .mockResolvedValueOnce(impact).mockResolvedValueOnce({ ...impact, items: [undone] })
  const write = () => client.adoptBatch(job, request, batch, key, signal)
  await expect(write()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  const receipt = await write()
  expect(send.mock.calls[0]).toStrictEqual(send.mock.calls[1])
  expect(send.mock.calls[1]).toEqual(['/ai/jobs/' + job.jobId + '/adopt-batch',
    { signal, method: 'POST', body: { scope: request, decision: batch }, operationId: key }, 200])
  await expect(client.undoAdoption(receipt, id(), signal)).resolves.toEqual(undone)
  expect(send.mock.calls[3]![1].body).toMatchObject({ reason: '撤销本次批量采纳' })
})

test('单条请求只带选择和原范围，撤销回执丢失后同键使用原先的影响预览', async () => {
  const { save, client, job, request, decision, saved, undone, impact, send, key } = setup()
  send.mockResolvedValueOnce(saved).mockResolvedValueOnce(impact)
    .mockRejectedValueOnce(new Error('断线')).mockResolvedValueOnce({ ...impact, items: [undone] })
  const receipt = await save()
  expect(send).toHaveBeenNthCalledWith(1, '/ai/jobs/' + job.jobId + '/adopt', {
    method: 'POST', signal, operationId: key, body: { scope: request, decision },
  }, 200)
  const op = id()
  await expect(client.undoAdoption({ ...receipt }, op, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(client.undoAdoption(receipt, op, signal)).rejects.toThrow('断线')
  await expect(client.undoAdoption(receipt, id(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(await client.undoAdoption(receipt, op, signal)).toEqual(undone)
  expect(send).toHaveBeenCalledTimes(4)
  expect(send.mock.calls[2]).toEqual(send.mock.calls[3])
  expect(send.mock.calls[2]![1]).toMatchObject({ operationId: op,
    body: { baseVersion: saved.version, preview: impact.preview } })
  await expect(client.undoAdoption(receipt, op, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
})

test('无变更、跨目标或伪造版本都不产生撤销权限', async () => {
  const { save, client, saved, prior, send } = setup()
  send.mockResolvedValueOnce({ ...saved, version: prior.version })
    .mockResolvedValueOnce({ ...saved, recordId: id() }).mockResolvedValueOnce({ ...saved, version: saved.version + 1 })
  await expect(client.undoAdoption(await save(), id(), signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  for (let i = 0; i < 2; i++) await expect(save()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect(send).toHaveBeenCalledTimes(3)
})

test('补偿、后续版、跨目标或争议均需手工判断，不能自动确认', async () => {
  for (const change of [{ compensationRequired: true }, { later: [id()] }, { blocked: 'FIELD_CHANGED' },
    { targets: [{ id: id(), baseVersion: 4 }] }, { references: [id()] }]) {
    const { save, client, saved, impact, send } = setup()
    send.mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...impact, ...change })
    await expect(client.undoAdoption(await save(), id(), signal)).rejects.toMatchObject({ code: 'STALE_PREVIEW' })
    expect(send).toHaveBeenCalledTimes(2)
  }
})

test('拒绝空理由、混入替换值、多个目标和未绑定的写入', async () => {
  const { save, decision, request, send } = setup()
  for (const reason of ['', '  ', '零\u0000', '字'.repeat(4097)]) {
    Object.assign(decision, { reason })
    await expect(save()).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  Object.assign(decision, { reason: '核对原文', value: '替换值' })
  await expect(save()).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  Reflect.deleteProperty(decision, 'value')
  request.targetVersions.push({ recordId: id(), version: 2 })
  await expect(save()).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  request.targetVersions = []
  await expect(save()).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(send).not.toHaveBeenCalled()
})
