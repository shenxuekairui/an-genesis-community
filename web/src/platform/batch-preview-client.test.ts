import { expect, test } from 'vitest'
import { isBatchPreview, type BatchPreview, type BatchPreviewRequest } from '../../../contracts/batches.ts'
import { batchPreviewClient } from './batch-preview-client.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const batchId = id(1), a = id(2), b = id(3), c = id(4)
const zero = { addedRuns: 0, addedSamples: 0, addedReadings: 0 }

function request(): BatchPreviewRequest {
  const reading = { label: '电位', status: 'quantified', raw: '−0.00', unit: 'mV' }
  return { batchId, rowKind: 'reading', selectedRowIds: [c, a], rows: [
    { rowId: a, changes: { reading } },
    { rowId: b, changes: { reading: { ...reading, unit: '' } } },
    { rowId: c, changes: { reading: { label: '电位', status: 'pending' } } },
  ] }
}

const invalid = { rowId: b, status: 'invalid', error: 'INVALID_INPUT' } as const
const good: BatchPreview = {
  batchId, rowKind: 'reading', canCommit: true, counts: { ...zero, addedRuns: 1, addedReadings: 2 },
  rows: [{ rowId: a, status: 'ready' }, invalid, { rowId: c, status: 'ready' }],
}
const empty: BatchPreview = {
  ...good, canCommit: false, counts: zero,
  rows: [{ rowId: a, status: 'skipped' }, invalid, { rowId: c, status: 'skipped' }],
}

const error = (code: string) => Object.assign(new Error(code), { code })
function bind(answer: (body: BatchPreviewRequest) => unknown = () => good) {
  const calls: Parameters<Parameters<typeof batchPreviewClient>[0]>[] = []
  const lifetime = new AbortController()
  const stale = error('STALE_SESSION')
  let current = true
  const client = batchPreviewClient(async (...args) => {
    calls.push(args)
    return answer(args[1].body)
  }, () => { if (!current) throw stale }, lifetime.signal, error)
  return { client, calls, lifetime, stale, switchAccount() { current = false } }
}

test('posts only the ordered snapshot and isolates both sides of a preview with a missing unit', async () => {
  const input = request(), reply = structuredClone(good)
  const { client, calls } = bind(() => reply)
  const pending = client.preview(input)
  const changes = input.rows[0]!.changes
  if ('reading' in changes) changes.reading.unit = ''
  input.selectedRowIds.length = 0
  const result = await pending
  const signal = calls[0]![1].signal
  expect(signal instanceof AbortSignal).toBe(true)
  expect(calls).toStrictEqual([['/batches/preview', { method: 'POST', body: request(), signal }, 200]])
  reply.rows[0]!.rowId = id(9)
  reply.counts.addedReadings = 99
  expect(result).toStrictEqual(good)
})

test('an empty selection and a selected invalid row both give zero increments', async () => {
  const blocked = { ...good, counts: zero, canCommit: false }
  const { client } = bind(body => body.selectedRowIds.length ? blocked : empty)
  expect(await client.preview({ ...request(), selectedRowIds: [] })).toStrictEqual(empty)
  const all = { ...request(), selectedRowIds: [a, b, c] }
  expect(await client.preview(all)).toStrictEqual(blocked)
  await expect(bind().client.preview(all)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

test('sample rows with identical labels stay distinct and never count as executions', async () => {
  const rows = [a, b, c].map(rowId => ({ rowId, changes: { label: '同名样品', state: '待测' } }))
  const input: BatchPreviewRequest = { batchId, rowKind: 'sample', rows, selectedRowIds: [b, a, c] }
  const reply = { batchId, rowKind: 'sample', canCommit: true, counts: { ...zero, addedSamples: 3 },
    rows: rows.map(({ rowId }) => ({ rowId, status: 'ready' })) }
  expect(await bind(() => reply).client.preview(input)).toStrictEqual(reply)
  const wrong = { ...reply, counts: { ...reply.counts, addedRuns: 1 } }
  await expect(bind(() => wrong).client.preview(input)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

test('only an explicitly linked sample can become unavailable', async () => {
  const changes = { body: '合成运行', sample: { sampleId: id(5), version: 2 } }
  const input: BatchPreviewRequest = { batchId, rowKind: 'run', rows: [{ rowId: a, changes }], selectedRowIds: [a] }
  const reply = { batchId, rowKind: 'run', canCommit: false, counts: zero,
    rows: [{ rowId: a, status: 'invalid', error: 'SAMPLE_UNAVAILABLE' }] }
  const { client } = bind(() => reply)
  expect(await client.preview(input)).toStrictEqual(reply)
  input.rows[0]!.changes = { body: changes.body }
  await expect(client.preview(input)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

test('rejects a transport that rewrites its copy to make an unrelated preview look valid', async () => {
  let matchesRewrite = false
  const { client } = bind(body => {
    body.selectedRowIds.length = 0
    matchesRewrite = isBatchPreview(empty, body)
    return empty
  })
  await expect(client.preview(request())).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect(matchesRewrite).toBe(true)
})

test('rejects bad identities, tenant overrides and getters before dispatch', async () => {
  const { client, calls } = bind()
  let reads = 0
  const accessor = request(), nested = request(), duplicate = request(), sparse = request()
  Object.defineProperty(accessor.rows[0]!, 'changes', {
    enumerable: true, get() { reads++; return request().rows[0]!.changes },
  })
  Object.assign(nested.rows[0]!.changes, { spaceId: id(9) })
  duplicate.rows[1]!.rowId = a
  Reflect.deleteProperty(sparse.rows, '1')
  for (const input of [
    accessor, nested, duplicate, sparse, { ...request(), userId: id(8) }, { ...request(), batchId: a },
    { ...request(), operationId: id(9) }, { ...request(), get toJSON() { reads++; return () => request() } },
    { ...request(), selectedRowIds: [a, a] }, { ...request(), selectedRowIds: [id(7)] },
  ]) await expect(client.preview(input)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(reads).toBe(0)
  expect(calls.length).toBe(0)
})

test('measures the UTF-8 bytes of the entire escaped JSON request at exactly 64 KiB', async () => {
  const changes = { body: '甲🧪"\n\\'.repeat(4096) }
  const input: BatchPreviewRequest = { batchId, rowKind: 'run', rows: [{ rowId: a, changes }], selectedRowIds: [a] }
  const bytes = () => new TextEncoder().encode(JSON.stringify(input)).byteLength
  changes.body += 'x'.repeat(65536 - bytes())
  const reply = { batchId, rowKind: 'run', canCommit: true,
    counts: { ...zero, addedRuns: 1 }, rows: [{ rowId: a, status: 'ready' }] }
  const { client, calls } = bind(() => reply)
  expect(bytes()).toBe(65536)
  expect(await client.preview(input)).toStrictEqual(reply)
  changes.body += 'x'
  expect(bytes()).toBe(65537)
  await expect(client.preview(input)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(calls.length).toBe(1)
})

test('a 200 reply must preserve row order, evidence, identity and atomic counts without getters', async () => {
  let reads = 0
  const accessor = structuredClone(good)
  Object.defineProperty(accessor.counts, 'addedRuns', { enumerable: true, get() { reads++; return 1 } })
  for (const reply of [
    null, accessor, { ...good, batchId: id(9) }, { ...good, rowKind: 'sample' },
    { ...good, rows: [...good.rows].reverse() }, { ...good, counts: { ...good.counts, addedRuns: 2 } },
    { ...good, spaceId: id(9) }, { ...good, rows: [good.rows[0], { ...invalid, error: 'SAMPLE_UNAVAILABLE' }, good.rows[2]] },
  ]) await expect(bind(() => reply).client.preview(request())).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect(reads).toBe(0)
})

function deferred() {
  let resolve!: (reply: unknown) => void, reject!: (cause: Error) => void
  const promise = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

test('one caller can cancel without interrupting a newer selection on the same batch', async () => {
  const first = deferred(), second = deferred(), caller = new AbortController()
  const { client, calls } = bind(body => body.selectedRowIds.length ? first.promise : second.promise)
  const earlier = client.preview(request(), caller.signal)
  const later = client.preview({ ...request(), selectedRowIds: [] })
  const reason = new Error('selection changed')
  caller.abort(reason)
  expect(calls.map(call => call[1].signal.aborted)).toStrictEqual([true, false])
  second.resolve(empty)
  expect(await later).toStrictEqual(empty)
  first.resolve(good)
  await expect(earlier).rejects.toBe(reason)
  await expect(client.preview(request(), caller.signal)).rejects.toBe(reason)
  expect(calls.length).toBe(2)
})

test('transport errors pass through only while the binding is still active', async () => {
  const denied = Object.assign(error('NOT_FOUND'), { status: 404 })
  await expect(bind(() => { throw denied }).client.preview(request())).rejects.toBe(denied)
  for (const change of ['abort', 'replace', 'both']) {
    const late = deferred()
    const { client, lifetime, calls, switchAccount, stale } = bind(() => late.promise)
    const pending = client.preview(request())
    const reason = new Error('closed')
    if (change !== 'abort') switchAccount()
    if (change !== 'replace') lifetime.abort(reason)
    expect(calls[0]![1].signal.aborted).toBe(change !== 'replace')
    if (change === 'abort') late.reject(denied)
    else late.resolve(good)
    const expected = change === 'abort' ? reason : stale
    await expect(pending).rejects.toBe(expected)
    await expect(client.preview(request())).rejects.toBe(expected)
    expect(calls.length).toBe(1)
  }
})
