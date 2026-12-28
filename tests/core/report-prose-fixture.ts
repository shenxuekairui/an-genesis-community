import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { PreviewRequest, RenderedInputs } from '../../contracts/model-preview.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { ReportReceipt, SavedReport } from '../../contracts/report-history.ts'
import type { ReportProseRequest } from '../../contracts/report-prose.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { sourceFixture } from './source-fixture.ts'

export const model = { modelId: 'synthetic.prose', name: '合成整理', service: '进程内', text: true, vision: true }
export const groups = ['电位为 −1.400 V（R-1）。🧪仍待复测。', '假设温度可能有影响，产率未测。']
const prefix = '未选开头🧭。\r\n'
const body = prefix + groups.join('\r\n') + '\r\n未选结尾。'
const points = (s: string) => Array.from(s).length
type Call = { input: RenderedInputs, signal: AbortSignal, finish: (raw: string) => void }
type Choice = Partial<Pick<Preferences, 'aiEnabled' | 'textModelId' | 'visionModelId'>>

export async function proseFixture() {
  const f = await sourceFixture()
  const { alpha, beta, pool, origin, storage, limits } = f
  const app = createServer()
  const keys = new Set<string>()
  const calls: Call[] = []
  const general: RenderedInputs[] = []
  try {
    const deployments = createDeployments([{
      model, revision: 'synthetic-text-only-v1',
      adapter: async input => {
        general.push(input)
        throw new Error('Unexpected material dispatch')
      },
      // Let the test deliver a valid response even after cancellation.
      proseAdapter: (input, signal) => new Promise<string>(finish =>
        calls.push({ input: structuredClone(input), signal, finish })),
    }])
    await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, storage, limits, deployments })
    await app.ready()
  } catch (error) {
    await app.close()
    await f.close()
    throw error
  }

  async function send(path: string, status: number, payload?: object, key?: string, actor = alpha) {
    const method = path === '/preferences' && payload ? 'PATCH' : payload || path.endsWith('/cancel') ? 'POST' : 'GET'
    if (key) keys.add(key)
    const reply = await app.inject({
      method, url: '/api/v1' + path, ...(payload && { payload }),
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(key && { 'idempotency-key': key }) },
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (path.startsWith('/reports/prose/') || path.includes('/jobs')) {
      expect(reply.body).not.toMatch(/未选开头|未选结尾|合成依据|synthetic-text-only-v1/)
      if (path !== '/reports/prose/previews' || status !== 200) expect(reply.body).not.toMatch(/−1\.400|产率未测/)
    }
    return reply
  }

  async function settings(patch: Choice, actor = alpha) {
    const { version } = (await send('/preferences', 200, undefined, undefined, actor)).json<Preferences>()
    const saved = await send('/preferences', 200, { baseVersion: version, ...patch }, randomUUID(), actor)
    expect(saved.json()).toMatchObject(patch)
  }

  async function saved() {
    const record = (await send('/records', 201, { kind: 'note', body: '合成依据' }, randomUUID())).json<RecordReceipt>()
    const ids = { recordIds: [record.recordId] }
    const preview = await send('/reports/preview', 200, ids)
    const key = preview.headers['x-report-operation']
    if (typeof key !== 'string') throw new Error('Missing report operation')
    const { reportId } = (await send('/reports', 201, ids, key)).json<ReportReceipt>()
    const path = '/reports/' + reportId
    const edit = (baseVersion: number, text: string) =>
      send(path + '/edit', 201, { baseVersion, body: text }, randomUUID())
    await edit(1, body)
    const read = async () => (await send(path, 200)).json<SavedReport>()
    const head = await read()
    expect(head).toMatchObject({ reportId, version: 2, body, snapshot: { version: 2 } })
    let start = points(prefix)
    const ranges = groups.map(group => {
      const range = { start, end: start + points(group) }
      start = range.end + 2
      return range
    })
    const scope: ReportProseRequest = { modelId: model.modelId, selection: { reportId, version: 2, ranges } }
    return { scope, head, read, advance: () => edit(2, body + '仅修改未选结尾。') }
  }

  async function materials(): Promise<PreviewRequest> {
    const source = (await send('/sources', 201, { kind: 'text', text: '合成材料。' }, randomUUID())).json<SourceReceipt>()
    return {
      modelId: model.modelId, context: '', targetVersions: [],
      sourceRefs: [{ sourceId: source.sourceId, version: source.version, locator: { kind: 'text', start: 0, end: 4 } }],
    }
  }

  // Inspect only the synthetic owner's rows under the same lock and RLS as the routes.
  function stored(jobId: string, operation: string) {
    return authorized(pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      const jobs = await db.query('SELECT source_refs, target_versions, retry_of, suggestions FROM model_jobs WHERE id=$1', [jobId])
      const ops = await db.query('SELECT payload, result FROM operations WHERE operation_id=$1', [operation])
      return { jobs: jobs.rows, ops: ops.rows }
    })
  }

  async function close() {
    try {
      for (const call of calls) call.finish('{}')
      await app.close()
      await transaction(f.owner, async db => {
        const spaces = [alpha.spaceId, beta.spaceId]
        for (const table of ['model_jobs', 'report_pins', 'report_revisions', 'report_baselines',
          'revisions', 'records', 'source_versions', 'sources']) {
          await db.query('DELETE FROM ' + table + ' WHERE space_id IN ($1,$2)', spaces)
        }
        await db.query('DELETE FROM operations WHERE space_id IN ($1,$2) AND operation_id=ANY($3::uuid[])',
          [...spaces, [...keys]])
      })
    } finally { await f.close() }
  }
  return { alpha, beta, send, calls, general, settings, saved, materials, stored, close }
}
