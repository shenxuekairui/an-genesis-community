import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../contracts/model-job.ts'
import { modelPreview, type Confirmation, type ModelPreview, type PreviewRequest } from '../../contracts/model-preview.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { ReportReceipt, SavedReport } from '../../contracts/report-history.ts'
import type { ReportProsePlan, ReportProseRequest } from '../../contracts/report-prose.ts'
import { trialDeployments } from '../../server/src/ai/trial-deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { groups } from './report-prose-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const primary = 'deepseek-flash'
const comparison = 'gpt-5.4-mini'
const synthetic = {
  ELN_DEEPSEEK_MODEL: primary, DEEPSEEK_API_KEY: 'synthetic-only-main',
  ELN_OPENAI_MODEL: comparison, OPENAI_API_KEY: 'synthetic-only-comparison',
}
const prose = '/reports/prose'
const materials = '/ai'
const plan: ReportProsePlan = { parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] }
const answer = (result: object) => Response.json({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(result) } }],
})

test('D02 专用试用仅发送已确认句群，换模型重核，与普通材料共用含失败在内的三次额度', async () => {
  // Never delegate to a transport or the host budget. An unexpected fourth
  // invocation is counted even if the adapter catches the synthetic error.
  const send = vi.fn<Parameters<typeof trialDeployments>[1]>()
    .mockResolvedValueOnce(answer({ transcript: '合成材料', suggestions: [] }))
    .mockResolvedValueOnce(new Response('synthetic-only-failure', { status: 503 }))
    .mockResolvedValueOnce(answer(plan))
    .mockRejectedValue(new Error('Unexpected dispatch'))
  const reserve = vi.fn(() => true)
  const ordinary = trialDeployments(synthetic, send, reserve)
  const enabled = trialDeployments(synthetic, send, reserve, { reportProse: true })
  const fixture = await sourceFixture()
  const { alpha, pool, origin, limits, storage } = fixture
  const app = createServer()
  const defaultApp = createServer()
  const operations = new Set<string>()
  let selected = false

  async function http(path: string, status: number, payload?: object, key?: string, host = app) {
    if (key) operations.add(key)
    const method = !payload ? 'GET' : path === '/preferences' ? 'PATCH' : 'POST'
    const reply = await host.inject({
      method, url: '/api/v1' + path, ...(payload && { payload }),
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, ...(key && { 'idempotency-key': key }) },
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    expect(reply.body).not.toMatch(/synthetic-only-|Bearer |api\.deepseek\.com|api\.openai\.com/)
    if (path.includes('/jobs') || path.endsWith('/previews')) {
      expect(reply.body).not.toMatch(/未选开头|未选结尾|合成依据|未选材料/)
      if (path !== prose + '/previews' || status !== 200) expect(reply.body).not.toMatch(/−1\.400|产率未测/)
    }
    return reply
  }

  async function choose(textModelId: string | null) {
    const { version } = (await http('/preferences', 200)).json<Preferences>()
    const patch = { aiEnabled: textModelId !== null, textModelId, visionModelId: null }
    const reply = await http('/preferences', 200, { baseVersion: version, ...patch }, randomUUID())
    selected = patch.aiEnabled
    expect(reply.json()).toMatchObject(patch)
  }

  async function ticket(scope: PreviewRequest | ReportProseRequest) {
    const report = 'selection' in scope
    const path = (report ? prose : materials) + '/previews'
    const before = send.mock.calls.length
    const preview = (await http(path, 200, scope)).json<ModelPreview>()
    expect(Check(modelPreview, preview)).toBe(true)
    expect(preview.modelId).toBe(scope.modelId)
    expect(preview.renderedInputs).toStrictEqual({
      context: '', items: (report ? groups : ['合成材料']).map(text => ({ kind: 'text', text })),
    })
    expect(send).toHaveBeenCalledTimes(before)
    return { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
  }

  async function confirm(route: string, proof: Confirmation, modelId: string, count: number) {
    const key = randomUUID()
    const submit = async () => (await http(route + '/jobs', 202, proof, key)).json<ModelJob>()
    const { jobId } = await submit()
    const read = async () => (await http('/jobs/' + jobId, 200)).json<ModelJob>()
    await expect.poll(async () => (await read()).status, { timeout: 3000, interval: 25 }).toMatch(/^(failed|succeeded)$/)
    const job = await read()
    expect(Check(modelJob, job)).toBe(true)
    expect(job).toMatchObject({ jobId, modelId })
    expect(await submit()).toStrictEqual(job)
    expect(send).toHaveBeenCalledTimes(count)
    expect(reserve).toHaveBeenCalledTimes(count)
    return job
  }

  try {
    const options = { prefix: '/api/v1', pool, origin, limits, storage }
    await defaultApp.register(identityRoutes, { ...options, deployments: ordinary })
    await defaultApp.ready()
    await app.register(identityRoutes, { ...options, deployments: enabled })
    await app.ready()
    expect((await http('/preferences', 200)).json()).toMatchObject({ aiEnabled: false, textModelId: null })
    expect((await http(prose + '/models', 200)).json()).toStrictEqual({ items: [] })

    const { recordId } = (await http('/records', 201, { kind: 'note', body: '合成依据' }, randomUUID())).json<RecordReceipt>()
    const scope = { recordIds: [recordId] }
    const key = (await http('/reports/preview', 200, scope)).headers['x-report-operation']
    if (typeof key !== 'string') throw new Error('Missing report operation')
    const { reportId } = (await http('/reports', 201, scope, key)).json<ReportReceipt>()
    const path = '/reports/' + reportId
    const prefix = '未选开头🧭。\r\n'
    const body = prefix + groups.join('\r\n') + '\r\n未选结尾。'
    await http(path + '/edit', 201, { baseVersion: 1, body }, randomUUID())
    const head = (await http(path, 200)).json<SavedReport>()
    expect(head).toMatchObject({ version: 2, body })
    let start = Array.from(prefix).length
    const ranges = groups.map(text => {
      const range = { start, end: start + Array.from(text).length }
      start = range.end + 2
      return range
    })
    const main = { modelId: primary, selection: { reportId, version: 2, ranges } }
    const other = { ...main, modelId: comparison }
    await http(prose + '/previews', 400, main)
    await choose(primary)
    // Even with the same account preference and material deployment, the
    // default registry must not substitute the ordinary extraction prompt.
    expect((await http('/models', 200, undefined, undefined, defaultApp)).json()).toMatchObject({
      items: [{ modelId: primary, service: 'DeepSeek' }, { modelId: comparison, service: 'OpenAI' }],
    })
    expect((await http(prose + '/models', 200, undefined, undefined, defaultApp)).json()).toStrictEqual({ items: [] })
    await http(prose + '/previews', 400, main, undefined, defaultApp)
    expect((await http(prose + '/models', 200)).json()).toStrictEqual({ items: [
      { modelId: primary, name: primary, service: 'DeepSeek', text: true, vision: false },
    ] })
    await http(prose + '/previews', 400, other)
    const { sourceId, version } = (await http('/sources', 201, {
      kind: 'text', text: '合成材料。未选材料。',
    }, randomUUID())).json<SourceReceipt>()
    const material: PreviewRequest = { modelId: primary, context: '', targetVersions: [],
      sourceRefs: [{ sourceId, version, locator: { kind: 'text', start: 0, end: 4 } }] }
    const proof = await ticket(material)
    await http(prose + '/jobs', 400, proof, randomUUID())
    expect(send).not.toHaveBeenCalled()
    const first = await confirm(materials, proof, primary, 1)
    expect(first.status).toBe('succeeded')
    expect((await http('/ai/jobs/' + first.jobId + '/suggestions', 200)).json())
      .toStrictEqual({ transcript: '合成材料', suggestions: [] })

    const passage = await ticket(main)
    await http('/ai/jobs', 400, passage, randomUUID())
    expect(send).toHaveBeenCalledOnce()
    const failed = await confirm(prose, passage, primary, 2)
    expect(failed).toMatchObject({ status: 'failed', failure: 'unavailable' })
    await http(prose + '/jobs/' + failed.jobId + '/review', 409, main)
    const previous = await ticket(main)
    await choose(comparison)
    expect((await http(prose + '/models', 200)).json()).toStrictEqual({ items: [
      { modelId: comparison, name: comparison, service: 'OpenAI', text: true, vision: false },
    ] })
    await http(prose + '/jobs', 400, previous, randomUUID())
    await http(prose + '/previews', 400, main)
    const fresh = await ticket(other)
    expect(fresh.previewId).not.toBe(previous.previewId)
    expect(fresh.scopeDigest).not.toBe(previous.scopeDigest)
    await http(prose + '/jobs', 400, { ...fresh, scopeDigest: previous.scopeDigest }, randomUUID())
    expect(send).toHaveBeenCalledTimes(2)
    const success = await confirm(prose, fresh, comparison, 3)
    expect(success.status).toBe('succeeded')
    const review = prose + '/jobs/' + success.jobId + '/review'
    await http('/ai/jobs/' + success.jobId + '/suggestions', 409)
    await http(review, 409, main)
    expect((await http(review, 200, other)).json()).toStrictEqual(plan)

    const exhausted = await confirm(prose, await ticket(other), comparison, 3)
    expect(exhausted).toMatchObject({ status: 'failed', failure: 'quota' })
    const last = await confirm(materials, await ticket({ ...material, modelId: comparison }), comparison, 3)
    expect(last).toMatchObject({ status: 'failed', failure: 'quota' })
    expect((await http(path, 200)).json()).toStrictEqual(head)

    expect(send.mock.calls.map(([url]) => url)).toStrictEqual([
      'https://api.deepseek.com/chat/completions', 'https://api.deepseek.com/chat/completions',
      'https://api.openai.com/v1/chat/completions',
    ])
    for (const [index, [, init]] of send.mock.calls.entries()) {
      const raw = String(init?.body)
      expect(raw).not.toMatch(/未选开头|未选结尾|未选材料|合成依据|image_url|pngBase64|synthetic-only-/)
      for (const id of [recordId, reportId, sourceId, alpha.spaceId]) expect(raw).not.toContain(id)
      const payload = JSON.parse(raw)
      const general = index === 0
      const texts = general ? ['合成材料'] : groups
      expect(payload).toStrictEqual({
        ...(index === 2
          ? { model: comparison, reasoning_effort: 'none', max_completion_tokens: 4096, store: false }
          : { model: primary, thinking: { type: 'disabled' }, max_tokens: 4096 }),
        stream: false, response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: expect.stringContaining(general ? 'suggestions' : 'parts') },
          { role: 'user', content: texts.map((text, i) => ({ type: 'text', text: JSON.stringify({ index: i, text }) })) },
        ],
      })
      if (!general) expect(payload.messages[0].content).not.toContain('inputIndices')
      for (const text of [...groups, '合成材料']) {
        expect(raw.split(text).length - 1).toBe(texts.includes(text) ? 1 : 0)
      }
    }
  } finally {
    try {
      if (selected) await choose(null)
    } finally {
      try {
        await Promise.all([app.close(), defaultApp.close()])
        await transaction(fixture.owner, async db => {
          for (const table of ['model_jobs', 'report_pins', 'report_revisions', 'report_baselines',
            'revisions', 'records', 'source_versions', 'sources']) {
            await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
          }
          await db.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
            [alpha.spaceId, [...operations]])
        })
      } finally { await fixture.close() }
    }
  }
})
