import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { ReportSnapshot } from '../../contracts/report.ts'
import type { ReportReceipt, SavedReport } from '../../contracts/report-history.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { sourceFixture } from './source-fixture.ts'

// Keep Fastify, session checks, RLS and report storage real. Stub only the
// browser boundary, including the interval between the two authorized reads.
const render = vi.hoisted(() => vi.fn<(edition: SavedReport, signal: AbortSignal) => Promise<Buffer>>())
vi.mock('../../server/src/reports/pdf.ts', () => ({ renderReportPdf: render }))

const bytes = Buffer.from('%PDF-1.7\n%合成字节\n%%EOF\n')
const lifetime = new AbortController()
const keys = new Set<string>()
let f: Awaited<ReturnType<typeof sourceFixture>>
let pending = Promise.resolve()

// Drain a late request before teardown, including a nested request in the
// renderer. Each case creates its own report and has its own PG time budget.
function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      lifetime.signal.throwIfAborted()
      render.mockReset().mockResolvedValue(bytes)
      return run()
    })
    // The test receives the original rejection. Keep only a settlement
    // barrier for teardown and the next independent example.
    pending = work.catch(() => {})
    return work
  }
}
beforeAll(phase(async () => { f = await sourceFixture() }))

afterAll(async () => {
  lifetime.abort()
  await pending
  if (!f) return
  try {
    const spaces = [f.alpha.spaceId, f.beta.spaceId]
    await transaction(f.owner, async db => {
      for (const table of ['trash_entries', 'report_pins', 'report_revisions', 'report_baselines', 'revisions', 'records']) {
        await db.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', spaces)
      }
      await db.query('DELETE FROM operations WHERE space_id IN ($1,$2) AND operation_id=ANY($3::uuid[])',
        [...spaces, [...keys]])
    })
    expect((await f.owner.query('SELECT 1 FROM model_jobs WHERE space_id IN ($1,$2) LIMIT 1', spaces)).rowCount).toBe(0)
  } finally { await f.close() }
})

type Session = { cookie: string, csrf: string }
function headers(user: Session) {
  lifetime.signal.throwIfAborted()
  return { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf }
}
async function post(path: string, payload: object, operation: string | null = randomUUID()) {
  if (operation) keys.add(operation)
  const reply = await f.app.inject({ method: 'POST', url: '/api/v1' + path, payload,
    headers: { ...headers(f.alpha), ...(operation && { 'idempotency-key': operation }) } })
  expect(reply.statusCode, path).toBe(operation ? 201 : 200)
  return reply
}
async function get(path: string, user: Session = f.alpha) {
  return f.app.inject({ method: 'GET', url: '/api/v1' + path, headers: headers(user) })
}

async function saved() {
  const row = (await post('/records', { kind: 'note', body: '合成依据' })).json<RecordReceipt>()
  const selection = { recordIds: [row.recordId] }
  const preview = await post('/reports/preview', selection, null)
  const operation = preview.headers['x-report-operation']
  if (typeof operation !== 'string') throw new Error('Missing review operation')
  const { reportId } = (await post('/reports', selection, operation)).json<ReportReceipt>()
  const path = '/reports/' + reportId
  const body = '历史意见，见 R-1。'
  await post(path + '/edit', { baseVersion: 1, body })
  const expected: SavedReport = { reportId, version: 2, body, restores: null,
    snapshot: { ...preview.json<ReportSnapshot>(), version: 2 } }
  const url = (version: string) => path + '/versions/' + version + '/pdf'
  return { row, expected, path, url }
}

async function duringRender(url: string, work: () => Promise<void>, user: Session = f.alpha) {
  let observed: Promise<void> | undefined
  render.mockImplementationOnce(async () => {
    observed = (async () => {
      // Fail immediately on a retained connection or account lock instead
      // of deadlocking a nested logout / write behind the PDF request.
      expect(f.pool.totalCount).toBe(f.pool.idleCount)
      const lock = await f.owner.query('SELECT id FROM users WHERE space_id=$1 FOR UPDATE NOWAIT', [f.alpha.spaceId])
      expect(lock.rowCount).toBe(1)
      await work()
    })()
    await observed
    return bytes
  })
  const reply = await get(url, user)
  expect(render).toHaveBeenCalledTimes(1)
  // Surface the original assertion even if Fastify turned it into a 503.
  await observed
  return reply
}

function denied(reply: Awaited<ReturnType<typeof get>>, status: number, code: string) {
  expect(reply.statusCode).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  expect(reply.headers['content-type']).toContain('application/json')
  for (const header of ['content-disposition', 'x-report-id', 'x-report-version']) {
    expect(reply.headers[header]).toBeUndefined()
  }
  expect(reply.json()).toMatchObject({ error: { code, retryable: status === 503 } })
  expect(reply.body).not.toMatch(/%PDF-|合成字节|历史意见|合成依据|渲染器内部/)
}

test('D02 downloads the exact historical edition while another edit commits without waiting for print', phase(async () => {
  expect((await get('/session')).json()).toMatchObject({ aiEnabled: false })
  const { path, url, expected } = await saved()
  await post(path + '/edit', { baseVersion: 2, body: '打印前的新意见。' })
  const reply = await duringRender(url('2'), async () => {
    await post(path + '/edit', { baseVersion: 3, body: '打印中的补充。' })
  })
  expect(render.mock.calls[0]![0]).toStrictEqual(expected)
  expect(render.mock.calls[0]![1]).toBeInstanceOf(AbortSignal)
  expect(reply.statusCode).toBe(200)
  expect(reply.headers).toMatchObject({
    'cache-control': 'no-store', 'content-type': 'application/pdf',
    'content-disposition': 'attachment; filename="an-genesis-report-v2.pdf"',
    'x-report-id': expected.reportId, 'x-report-version': '2',
  })
  expect(Number(reply.headers['content-length'])).toBe(bytes.length)
  expect(reply.rawPayload.equals(bytes)).toBe(true)
}))

test('wrong account, unknown or invalid edition, query override and HEAD cannot start rendering', phase(async () => {
  const { url } = await saved()
  denied(await get(url('2'), f.beta), 404, 'NOT_FOUND')
  denied(await get(url('3')), 404, 'NOT_FOUND')
  for (const version of ['0', '02', '2147483648']) denied(await get(url(version)), 400, 'INVALID_INPUT')
  denied(await get(url('1') + '?version=2'), 400, 'INVALID_INPUT')
  const head = await f.app.inject({ method: 'HEAD', url: '/api/v1' + url('2'), headers: headers(f.alpha) })
  expect(head.statusCode).toBe(404)
  expect(render).not.toHaveBeenCalled()
}))

test('moving an underlying record to trash during print withholds the already rendered bytes', phase(async () => {
  const { row, url } = await saved()
  const target = { kind: 'record', id: row.recordId, version: row.version }
  const preview = (await post('/trash/preview', target, null)).json<TrashPreview>()
  expect(preview.counts.snapshots).toBe(1)
  const result = await duringRender(url('2'), async () => {
    await post('/trash', { preview, confirm: true })
  })
  denied(result, 404, 'NOT_FOUND')
  denied(await get(url('2')), 404, 'NOT_FOUND')
  expect(render).toHaveBeenCalledTimes(1)
}))

test('revoking only the printing session during rendering prevents delivery to that session', phase(async () => {
  const { url } = await saved()
  const login = await f.app.inject({ method: 'POST', url: '/api/v1/sessions', headers: { origin: f.origin }, payload: f.admin })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  const peer = { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']) }
  const reply = await duringRender(url('2'), async () => {
    const logout = await f.app.inject({ method: 'POST', url: '/api/v1/sessions/logout', headers: headers(peer) })
    expect(logout.statusCode).toBe(204)
  }, peer)
  denied(reply, 401, 'SESSION_EXPIRED')
  expect((await get(url('2'))).statusCode).toBe(200)
}))

test('a renderer failure has no attachment or internal message and a fresh request can retry', phase(async () => {
  const { url } = await saved()
  render.mockRejectedValueOnce(new Error('渲染器内部'))
  denied(await get(url('2')), 503, 'TEMPORARY_FAILURE')
  expect((await get(url('2'))).rawPayload.equals(bytes)).toBe(true)
  expect(render).toHaveBeenCalledTimes(2)
}))
