import { expect, test } from 'vitest'
import { previewCounts, type BatchReceipt, type NewBatchWrite } from '../../../contracts/batches.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'

const id = (n: number) => '00000000-0000-4000-9000-' + String(n).padStart(12, '0')
const key = id(9)
function write(): NewBatchWrite {
  const rows = [2, 3].map(n => ({ rowId: id(n), changes: {
    reading: { label: '合成读数' + n, status: 'quantified', raw: '−0.01', unit: 'mV' },
  } }))
  return { request: { rowKind: 'reading', batchId: id(1), rows, selectedRowIds: [id(3), id(2)] },
    execution: { state: 'ended', confirmedRowIds: [id(2), id(3)], body: '一次合成运行' } }
}

function receipt(): BatchReceipt {
  return { batchId: id(1), rowKind: 'reading', counts: previewCounts('reading', 2),
    rows: [2, 3].map(n => ({ rowId: id(n), targetId: id(n + 2) })) }
}

async function bind(respond = async () => Response.json(receipt(), { status: 201 })) {
  const requests: RequestInit[] = []
  const session = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    expect(url).toBe('/api/v1/batches')
    requests.push(init!)
    return respond()
  })
  const owner = await session.current()
  return { session, requests, client: session.bindBatchPreview(owner, session.expirySignal(owner)) }
}

test('dispatches a snapshot with the caller key and checks receipt order against table order', async () => {
  const { client, requests } = await bind()
  const input = write()
  const pending = client.commit(input, key)
  input.request.rows.pop()
  await expect(pending).resolves.toEqual(receipt())
  expect(requests).toHaveLength(1)
  expect(requests[0]!.method).toBe('POST')
  expect(new Headers(requests[0]!.headers).get('Idempotency-Key')).toBe(key)
  expect(JSON.parse(String(requests[0]!.body))).toEqual(write())
})

test('rejects missing execution, wrong key and oversized execution before dispatch', async () => {
  const { client, requests } = await bind()
  await expect(client.commit({ request: write().request }, key)).rejects.toMatchObject({ written: false })
  await expect(client.commit(write(), id(2))).rejects.toMatchObject({ written: false })
  const large = write()
  large.execution!.body = '光'.repeat(23000)
  await expect(client.commit(large, key)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE', written: false })
  expect(requests).toHaveLength(0)
})

test('never confirms an unrelated batch, reordered rows, duplicates, wrong totals or partial acknowledgment', async () => {
  const good = receipt()
  const responses = [
    { ...good, batchId: id(8) }, { ...good, rows: [...good.rows].reverse() },
    { ...good, rows: good.rows.map(row => ({ ...row, targetId: id(4) })) },
    { ...good, counts: { ...good.counts, addedRuns: 2 } }, { ...good, rows: good.rows.slice(1) },
  ]
  for (const response of responses) {
    const { client } = await bind(async () => Response.json(response, { status: 201 }))
    await expect(client.commit(write(), key)).rejects.toMatchObject({ code: 'INVALID_RESPONSE', written: 'unknown' })
  }
})

test('switching sessions retires the old writer even when a valid reply arrives late', async () => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const { session, client, requests } = await bind(() => pending)
  const first = client.commit(write(), key)
  await session.current()
  finish(Response.json(receipt(), { status: 201 }))
  await expect(first).rejects.toBeDefined()
  await expect(client.commit(write(), key)).rejects.toBeDefined()
  expect(requests).toHaveLength(1)
})

test('distinguishes a rejected preview from an interrupted write', async () => {
  const stale = await bind(async () => Response.json(
    { error: { code: 'STALE_PREVIEW', retryable: false } }, { status: 409 },
  ))
  await expect(stale.client.commit(write(), key)).rejects.toMatchObject({ code: 'STALE_PREVIEW', written: false })
  const malformed = await bind(async () => Response.json({ error: { code: 'STALE_PREVIEW' } }, { status: 409 }))
  await expect(malformed.client.commit(write(), key)).rejects.toMatchObject({ written: 'unknown' })
  const dropped = await bind(async () => { throw new TypeError('synthetic interruption') })
  await expect(dropped.client.commit(write(), key)).rejects.toMatchObject({ written: 'unknown' })
})

test('continuation uses a fresh key and rejects a second execution in the returned counts', async () => {
  const later = write()
  later.request.afterOperationId = id(6)
  const response = { ...receipt(), counts: { addedRuns: 0, addedReadings: 2, addedSamples: 0 } }
  const { client, requests } = await bind(async () => Response.json(response, { status: 201 }))
  await expect(client.commit(later, id(6))).rejects.toMatchObject({ written: false })
  const root = write()
  root.request.sourceRowIds = [id(2), id(3), key]
  await expect(client.commit(root, key)).rejects.toMatchObject({ written: false })
  expect(requests).toHaveLength(0)
  await expect(client.commit(later, key)).resolves.toEqual(response)
  expect(JSON.parse(String(requests[0]!.body))).toEqual(later)
  const wrong = await bind()
  await expect(wrong.client.commit(later, key)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

test('a read-only impact check sends only the receipt identity and rejects mismatched or malformed effects', async () => {
  const good = { ...receipt(), operationId: key, ordinal: 1, counts: { runs: 1, samples: 0, readings: 2 }, blockers: [] }
  const responses = [good, { ...good, operationId: id(7) }, { ...good, ordinal: 2 },
    { ...good, counts: { ...good.counts, runs: 0 } }, { ...good, rows: good.rows.toReversed() },
    { ...good, blockers: ['unknown'] }, { ...good, blockers: ['referenced', 'referenced'] }]
  let n = 0
  const session = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    expect(url).toBe('/api/v1/batches/undo-preview')
    expect(new Headers(init!.headers).has('Idempotency-Key')).toBe(false)
    expect(JSON.parse(String(init!.body))).toEqual({ batchId: good.batchId, operationId: key })
    return Response.json(responses[n++]!)
  })
  const owner = await session.current()
  const client = session.bindBatchPreview(owner, session.expirySignal(owner))
  const check = () => client.inspect(receipt(), key, 1, new AbortController().signal)
  await expect(check()).resolves.toEqual(good)
  for (const _ of responses.slice(1)) await expect(check()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  session.lock()
  await expect(check()).rejects.toBeDefined()
  expect(n).toBe(responses.length)
})
