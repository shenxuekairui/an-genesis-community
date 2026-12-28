import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'

const signal = new AbortController().signal
const record = crypto.randomUUID()
const preview = {
  title: '简报', selection: '手选', asOf: '2026-12-28T00:00:00.000Z', version: 1,
  citations: [{ code: 'R-1', label: '记录', version: 2 }], comparisons: [],
  statements: [{ kind: 'executed', refs: ['R-1'], text: '共一条' }],
}
const authenticated = () => Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
async function setup(...replies: (Promise<Response> | Response)[]) {
  const queue = [authenticated(), ...replies]
  const send = vi.fn<typeof fetch>(async () => queue.shift()!)
  const host = createSessionClient(send)
  const account = await host.current()
  return { host, send, read: host.bindReportPreview(account) }
}

test('report requests send only the unique selection in order and reject malformed or incomplete snapshots', async () => {
  const { read, send } = await setup(Response.json(preview), Response.json(preview),
    Response.json({ ...preview, statements: [] }), Response.json(preview, { status: 201 }))
  for (const bad of [[], ['bad'], Array<string>(101).fill(record)]) {
    await expect(read(bad, signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  }
  expect(send).toHaveBeenCalledTimes(1)
  expect(await read([record, record], signal)).toEqual(preview)
  expect(send.mock.calls[1]?.[0]).toBe('/api/v1/reports/preview')
  expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({ recordIds: [record] })
  for (const input of [[record, crypto.randomUUID()], [record], [record]]) {
    await expect(read(input, signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  }
})

test('an old report response cannot cross a renewed session, even with the same user', async () => {
  let resolve!: (response: Response) => void
  const { host, read, send } = await setup(new Promise<Response>(ready => { resolve = ready }), authenticated())
  const pending = read([record], signal)
  await host.current()
  resolve(Response.json(preview))
  await expect(pending).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(read([record], signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(send).toHaveBeenCalledTimes(3)
})
