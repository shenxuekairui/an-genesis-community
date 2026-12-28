import { expect, test, vi } from 'vitest'
import type { FieldValue } from '../../../contracts/field-value.ts'
import type { BindingDetail } from '../../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../../contracts/records.ts'
import { catalogWrites } from './catalog-requests.ts'
import { planClient } from './plan-client.ts'
import { SessionRequestError } from './request-error.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const signal = () => new AbortController().signal
const stamp = '2026-12-28T00:00:00.000Z'
const recordId = id(1)
const runId = id(2)
const fieldVersionId = id(11)
const disagreement = 'S4 讨论电位与 S2 纸本不符'
const reason = '对照新日志，维持原电位'
const excerpt = (n: number, start = 0): SourceRef => ({
  sourceId: id(n), version: 1, locator: { kind: 'text', start, end: start + 8 },
})
const paper = excerpt(20)
const discussion = excerpt(21)
const stirring = excerpt(21, 12)
const log = excerpt(22, 10)
const whole = { sourceId: log.sourceId, version: log.version }
const receipt = (version: number): RecordReceipt => ({ recordId, runId, version, revisionId: id(30 + version) })
const recordPath = '/records/' + recordId
const revisionPath = '/revisions/' + receipt(4).revisionId
const impact = { targets: [{ id: recordId, baseVersion: 4 }], references: [], later: [],
  preview: '1'.repeat(64), blocked: null, compensationRequired: false }

function record(version: number): RecordDetail {
  return { ...receipt(version), kind: 'experiment', execution: 'ended', body: '合成试验',
    createdAt: stamp, modifiedAt: stamp, filing: 'unfiled', relatedIds: [], mergedIds: [], mergedInto: null,
    sections: {}, events: [], occurred: { precision: 'unknown', localDate: null },
    sourceRefs: [paper, discussion, stirring, whole, excerpt(24), ...(version >= 3 ? [log] : [])] }
}

// Start with a manually entered reading. v2 flags it, v3 links S5,
// v4 upholds the reading and v5 undoes only that decision.
function detail(version: number): BindingDetail {
  const common = { subject: 'B 组', method: '纸本与日志核对' }
  const context = { reference: 'Ag/AgCl', timepoint: '结束时' }
  return {
    recordId, version, revisionId: receipt(version).revisionId,
    definitions: [
      { fieldId: id(10), fieldVersionId, version: 5, definition: { ...common, ...context, label: '电位',
        meaning: '电位', role: 'actual', input: { kind: 'quantity', unit: 'V' } } },
      { fieldId: id(12), fieldVersionId: id(13), version: 1, definition: { ...common, label: '搅拌',
        meaning: '搅拌条件', role: 'planned', input: { kind: 'text' } } },
    ],
    bindings: { fields: [
      { fieldVersionId, entry: { ...context, fieldVersionId, role: 'actual', status: 'confirmed', runId,
        value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, disputed: version !== 1 && version !== 4,
        evidence: version === 1 ? [] : version === 4 ? [paper, discussion, log] : [paper, discussion] } },
      { fieldVersionId: id(13), entry: { fieldVersionId: id(13), role: 'planned', status: 'confirmed',
        value: { kind: 'text', raw: '下次调整搅拌' }, disputed: false, evidence: [stirring] } },
    ] },
  }
}

type Transport = Parameters<typeof planClient>[0]
async function start(linked = detail(3)) {
  const lifetime = new AbortController()
  const guard = vi.fn<() => void>()
  const next = detail(4)
  let head = 1
  const transmit: Transport = async (path, options) => {
    if (options.method === 'GET') {
      if (path === '/catalog/records?limit=20') return {
        items: [{ record: record(head), title: '', summary: '', folderIds: [], folderLabels: [],
          countsAsRun: true, hasUntranscribedImage: false, hasExternalOnly: false }],
        asOf: stamp, totalMatched: 1, nextCursor: null, distinctRunCount: 1,
        scope: { folderId: null, sort: 'occurred_desc', kind: null, execution: null, filing: null },
      }
      if (path === recordPath + '/revisions') return { items: Array.from({ length: head }, (_, i) => ({
        snapshot: record(i + 1), revisionId: receipt(i + 1).revisionId, version: i + 1, createdAt: stamp,
        authorId: id(40), reason: i === 1 ? disagreement : i === 3 ? reason : null, restores: null, evidence: [],
        undoes: i === 4 ? receipt(4).revisionId : null, action: ['create', 'edit', 'reference', 'edit', 'undo'][i],
      })) }
      if (path === recordPath + '/fields?version=1') return detail(1)
      if (path === recordPath + '/fields?version=2') return detail(2)
      if (path === recordPath + '/fields?version=3') return linked
      if (path === recordPath + '/fields?version=4') return next
      if (path === recordPath + '/fields?version=5') return detail(5)
      if (path === revisionPath + '/impact') return impact
    }
    if (options.method === 'POST' && path === '/review/dispute' && head === 1) {
      head = 2
      return receipt(2)
    }
    if (options.method === 'POST' && path === '/review/uphold' && head === 3) {
      head = 4
      return receipt(4)
    }
    if (options.method === 'POST' && path === revisionPath + '/undo' && head === 4) {
      head = 5
      return { ...impact, items: [receipt(5)] }
    }
    throw new Error('UNEXPECTED_REQUEST')
  }
  const send = vi.fn<Transport>(transmit)
  const catalog = catalogWrites(async (path, options, status) => {
    expect(head).toBe(2)
    expect([path, options, status]).toStrictEqual(['/record-commands', {
      method: 'POST', signal: expect.any(AbortSignal), operationId,
      body: { action: 'reference', targets: [{ id: recordId, baseVersion: 2 }], sourceRefs: [log] },
    }, 200])
    head = 3
    return { items: [receipt(3)] }
  }, guard)
  const client = planClient(send, guard, lifetime.signal, code => new SessionRequestError(code))
  const reading = await client.view((await client.list()).items[0]!)
  send.mockClear()
  return { client, reading, catalog, next, send, transmit, guard, lifetime }
}

async function fixture(linked = detail(3)) {
  const context = await start(linked)
  const { client, reading, send, catalog } = context
  const mark = client.fields.prepareDispute(reading, fieldVersionId, [paper, discussion], disagreement)
  const { saved: flagged } = await mark.save(signal())
  expect(flagged).toEqual({ record: record(2), detail: detail(2) })
  expect(() => client.fields.prepareUphold(flagged, fieldVersionId, [log], reason)).toThrow()
  const reference = await catalog.executeRecordCommand!({
    action: 'reference', targets: [{ id: recordId, baseVersion: flagged.record.version }], sourceRefs: [log],
  }, signal())
  expect(reference.items).toEqual([receipt(3)])
  const { saved: original } = await client.fields.latest(flagged, signal())
  expect(original).toEqual({ record: record(3), detail: linked })
  send.mockClear()
  const prepare = (evidence: SourceRef[] = [log]) =>
    client.fields.prepareUphold(original, fieldVersionId, evidence, reason)
  return { ...context, original, prepare }
}

const operationId = expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
const command = { target: receipt(3), fieldVersionId, evidence: [log], reason }

test('AC23 starts from an undisputed reading and pins two independent excerpts without editing the plan', async () => {
  const { client, reading, send } = await start()
  const { prepareDispute } = client.fields
  expect(reading.detail).toEqual(detail(1))
  for (const refs of [[], [paper], [discussion, stirring], [paper, excerpt(21, 1)], [paper, whole]]) {
    expect(() => prepareDispute(reading, fieldVersionId, refs, disagreement)).toThrow()
  }
  expect(() => prepareDispute(reading, id(13), [paper, discussion], disagreement)).toThrow()
  expect(() => prepareDispute(reading, fieldVersionId, [paper, discussion], '  ')).toThrow()
  expect(() => prepareDispute(structuredClone(reading), fieldVersionId, [paper, discussion], disagreement)).toThrow()
  const refs = structuredClone([paper, discussion])
  const attempt = prepareDispute(reading, fieldVersionId, refs, disagreement)
  refs.reverse()
  expect(send).not.toHaveBeenCalled()
  send.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
  await expect(attempt.save(signal())).rejects.toThrow('NETWORK_INTERRUPTED')
  expect(attempt.confirmed).toBe(false)
  const { saved, history } = await attempt.save(signal())
  expect(attempt.confirmed).toBe(true)
  expect(send.mock.calls[0]).toStrictEqual(['/review/dispute', {
    method: 'POST', signal: expect.any(AbortSignal), operationId,
    body: { target: receipt(1), fieldVersionId, evidence: [paper, discussion], reason: disagreement },
  }, 200])
  expect(send.mock.calls[1]).toStrictEqual(['/review/dispute', {
    ...send.mock.calls[0]![1], signal: expect.any(AbortSignal),
  }, 200])
  expect(send.mock.calls.slice(2).map(([path, options]) => [path, options.method])).toEqual([
    [recordPath + '/revisions', 'GET'], [recordPath + '/fields?version=2', 'GET'],
  ])
  expect(history).toEqual([record(1), record(2)])
  expect(saved).toEqual({ record: record(2), detail: detail(2) })
  expect(reading.detail).toEqual(detail(1))
  expect(() => prepareDispute(saved, fieldVersionId, [excerpt(24)], disagreement)).toThrow()
})

test('a lost receipt reuses the exact human decision and key, a confirmed receipt retries only pinned reads', async () => {
  const { send, original, prepare, transmit } = await fixture()
  const evidence = structuredClone([log])
  const attempt = prepare(evidence)
  evidence[0]!.locator = { kind: 'page', page: 3 }
  expect(send).not.toHaveBeenCalled()
  send.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
  await expect(attempt.save(signal())).rejects.toThrow('NETWORK_INTERRUPTED')
  expect(attempt.confirmed).toBe(false)
  expect(send.mock.calls).toStrictEqual([['/review/uphold', {
    signal: expect.any(AbortSignal), method: 'POST', operationId, body: command,
  }, 200]])
  send.mockImplementationOnce(transmit).mockRejectedValueOnce(new Error('READ_INTERRUPTED'))
  await expect(attempt.save(signal())).rejects.toThrow('READ_INTERRUPTED')
  expect(attempt.confirmed).toBe(true)
  expect(send.mock.calls[1]).toStrictEqual(['/review/uphold', {
    ...send.mock.calls[0]![1], signal: expect.any(AbortSignal),
  }, 200])
  const result = await attempt.save(signal())
  expect(send.mock.calls.slice(2).map(([path, options, status]) => [path, options.method, status])).toEqual([
    [recordPath + '/revisions', 'GET', 200], [recordPath + '/revisions', 'GET', 200],
    [recordPath + '/fields?version=4', 'GET', 200],
  ])
  expect(result.saved).toEqual({ record: record(4), detail: detail(4) })
  expect(result.history).toEqual([record(1), record(2), record(3), record(4)])
  expect(original.detail).toEqual(detail(3))
})

test('only a pinned, disputed confirmed field can use new evidence linked at the exact version and locator', async () => {
  const { client, original, prepare, send } = await fixture()
  const { prepareUphold } = client.fields
  for (const refs of [[], [paper], [log, log], [excerpt(22, 11)], [{ ...log, version: 2 }],
    [{ sourceId: log.sourceId, version: log.version }], [excerpt(23)]]) {
    expect(() => prepare(refs)).toThrow()
  }
  for (const field of [id(10), id(13), id(99)]) {
    expect(() => prepareUphold(original, field, [log], reason)).toThrow()
  }
  expect(() => prepareUphold(original, fieldVersionId, [log], '  ')).toThrow()
  expect(() => prepareUphold(structuredClone(original), fieldVersionId, [log], reason)).toThrow()
  expect(send).not.toHaveBeenCalled()
  const unconfirmed = detail(3)
  unconfirmed.bindings!.fields[0]!.entry!.status = 'disputed'
  const invalid = await fixture(unconfirmed)
  expect(() => invalid.prepare()).toThrow()
  expect(invalid.send).not.toHaveBeenCalled()
})

test('a stale decision cannot silently rebase, and an unrelated receipt never authorizes reads', async () => {
  const { prepare, send } = await fixture()
  const stale = prepare()
  send.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  await expect(stale.save(signal())).rejects.toThrow('STALE_PREVIEW')
  expect(stale.confirmed).toBe(false)
  for (const mismatch of [{ recordId: id(60) }, { version: 5 }, { runId: id(61) }, { revisionId: receipt(3).revisionId }]) {
    const attempt = prepare()
    send.mockResolvedValueOnce({ ...receipt(4), ...mismatch })
    await expect(attempt.save(signal())).rejects.toThrow('INVALID_RESPONSE')
    expect(attempt.confirmed).toBe(false)
  }
  expect(send.mock.calls).toHaveLength(5)
  for (const call of send.mock.calls) expect(call).toStrictEqual(['/review/uphold', {
    signal: expect.any(AbortSignal), method: 'POST', operationId, body: command,
  }, 200])
})

test('readback refuses changed precision, context, evidence, another slot or the wrong field version', async () => {
  const { prepare, send, next } = await fixture()
  const attempt = prepare()
  const changes: ((entry: FieldValue) => void)[] = [
    entry => { entry.value = { kind: 'quantity', raw: '−1.4', unit: 'V' } },
    entry => { entry.reference = next.definitions[0]!.definition.reference = 'SCE' },
    entry => { entry.evidence = [paper, log] },
    entry => { entry.disputed = true },
    () => { next.bindings!.fields[1]!.entry!.value = { kind: 'text', raw: '另一项修改' } },
    () => { next.definitions[0]!.version++ },
  ]
  for (const change of changes) {
    change(next.bindings!.fields[0]!.entry!)
    await expect(attempt.save(signal())).rejects.toThrow('INVALID_RESPONSE')
    expect(attempt.confirmed).toBe(true)
    Object.assign(next, detail(4))
  }
  expect((await attempt.save(signal())).saved.detail).toEqual(detail(4))
  expect(send.mock.calls.filter(([, request]) => request.method !== 'GET')).toHaveLength(1)
})

test('a foreign view, a late response after logout and a retry after switching accounts cannot cross sessions', async () => {
  const first = await fixture()
  const second = await fixture()
  expect(() => second.client.fields.prepareUphold(first.original, fieldVersionId, [log], reason)).toThrow()
  const pending = first.prepare()
  first.send.mockImplementationOnce(async () => {
    first.lifetime.abort(new Error('LOGGED_OUT'))
    return receipt(4)
  })
  await expect(pending.save(signal())).rejects.toThrow('LOGGED_OUT')
  expect(pending.confirmed).toBe(false)
  await expect(pending.save(signal())).rejects.toThrow('LOGGED_OUT')
  expect(first.send).toHaveBeenCalledTimes(1)
  const switched = second.prepare()
  second.guard.mockImplementation(() => { throw new SessionRequestError('STALE_SESSION') })
  await expect(switched.save(signal())).rejects.toThrow('STALE_SESSION')
  expect(second.send).not.toHaveBeenCalled()
})

test('the existing revision undo restores both original evidence and the dispute without changing another field', async () => {
  const { client, original, send, prepare } = await fixture()
  const { saved } = await prepare().save(signal())
  expect(() => client.fields.prepareUphold(saved, fieldVersionId, [excerpt(24)], reason)).toThrow()
  const review = await client.fields.reviewUndo(saved, original, signal())
  const undo = review.prepare('撤销核准', false)
  const restored = await undo.save(signal())
  expect(undo.confirmed).toBe(true)
  expect(restored.saved).toEqual({ record: record(5), detail: detail(5) })
  expect(restored.saved.detail.bindings).toEqual(original.detail.bindings)
  expect(send.mock.calls.filter(([path]) => path.startsWith('/revisions/'))).toStrictEqual([
    [revisionPath + '/impact', { method: 'GET', signal: expect.any(AbortSignal) }, 200],
    [revisionPath + '/undo', { method: 'POST', operationId, signal: expect.any(AbortSignal),
      body: { preview: impact.preview, baseVersion: 4, reason: '撤销核准' } }, 200],
  ])
})
