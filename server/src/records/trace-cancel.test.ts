import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { expect, test, vi } from 'vitest'
import type { Access } from './store.ts'
import { recordRoutes } from './routes.ts'

const root = { kind: 'sample', id: '00000000-0000-4000-b000-000000000001', version: 2 }
const node = { ...root, label: '合成样品', state: '分装前', consumed: false }
type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>

// Drive the registered handlers and the real graph traversal without a server
// or database. A second query would start expanding the sample's neighbors.
function route(path: string, authorized?: () => void) {
  const raw = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false })
  const reply = { raw, type: () => reply, send: vi.fn((body: Buffer) => JSON.parse(body.toString())) }
  const handlers = new Map<string, Handler>()
  const app = {
    get: (url: string, _schema: unknown, run: Handler) => handlers.set(url, run),
    post() {}, patch() {},
  }
  const query = vi.fn().mockResolvedValueOnce({ rows: [node] }).mockResolvedValue({ rows: [] })
  const context = {
    db: { query } as unknown as Access['db'], actor: { id: root.id, spaceId: root.id },
    storage: { root: resolve('synthetic-trace'), maxFileBytes: 1, quotaBytes: 1, freeReserveBytes: 0 },
  }
  recordRoutes(app as unknown as FastifyInstance, async (_req, work) => {
    authorized?.()
    return work(context)
  })
  const request = { params: { kind: root.kind, id: root.id }, query: { version: String(root.version) } }
  return { raw, query, send: reply.send, run: () => handlers.get(path)!(request as FastifyRequest, reply as unknown as FastifyReply) }
}

for (const path of ['/trace/:kind/:id', '/reverse-trace/:kind/:id']) {
  test(path + ' disconnect in the first query stops traversal before reading neighbors', async () => {
    const { raw, query, run, send } = route(path)
    const pending = run()
    expect(query).toHaveBeenCalledTimes(1)
    raw.emit('close')
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(query).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(raw.listenerCount('close')).toBe(0)
  })

  test(path + ' closed before or during authorization never begins reading the graph', async () => {
    const waiting = route(path, () => waiting.raw.emit('close'))
    const closed = route(path)
    closed.raw.destroyed = true
    for (const request of [waiting, closed]) {
      await expect(request.run()).rejects.toMatchObject({ name: 'AbortError' })
      expect(request.query).not.toHaveBeenCalled()
      expect(request.raw.listenerCount('close')).toBe(0)
    }
  })

  test(path + ' removes only its own listener after success and after authorization failure', async () => {
    const ok = route(path)
    const sentinel = vi.fn()
    ok.raw.once('close', sentinel)
    await expect(ok.run()).resolves.toMatchObject({ root })
    expect(ok.raw.listeners('close')).toEqual([sentinel])
    const denied = route(path, () => { throw new Error('SESSION_EXPIRED') })
    await expect(denied.run()).rejects.toThrow('SESSION_EXPIRED')
    expect(denied.raw.listenerCount('close')).toBe(0)
  })
}
