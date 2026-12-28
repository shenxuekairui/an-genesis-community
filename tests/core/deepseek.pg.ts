import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, PreviewRequest } from '../../contracts/model-preview.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { trialDeployments } from '../../server/src/ai/trial-deployments.ts'
import { sourceFixture } from './source-fixture.ts'

test('DeepSeek via the public model routes uses one confirmed selection per job and publishes only reviewed fields', async () => {
  const fixture = await sourceFixture()
  const { alpha, beta, pool, origin, limits, storage } = fixture
  const app = createServer()
  const modelId = 'deepseek-flash'
  const value = '合成文本'
  const content = JSON.stringify({ transcript: value, suggestions: [
    { inputIndices: [0], value, role: 'observation', reason: '原文', uncertain: false },
  ] })
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
      id: 'PRIVATE-provider-id', usage: { total_tokens: 12 } }))
    .mockResolvedValueOnce(new Response('PRIVATE-provider-detail', { status: 429 }))
  const deployments = trialDeployments({ ELN_DEEPSEEK_MODEL: modelId, DEEPSEEK_API_KEY: 'PRIVATE-synthetic' }, send)
  async function request(method: 'GET' | 'POST' | 'PATCH', path: string, status: number,
    payload?: object, key = randomUUID(), actor = alpha) {
    const reply = await app.inject({ method, url: '/api/v1' + path,
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(method !== 'GET' && path !== '/ai/previews' && { 'idempotency-key': key }) },
      ...(payload && { payload }),
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    expect(reply.body).not.toMatch(/PRIVATE|api\.deepseek\.com|Bearer |deepseek-flash-json/)
    return reply
  }
  try {
    await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
    await app.ready()
    expect((await request('GET', '/models', 200)).json()).toStrictEqual({ items: [
      { modelId, service: 'DeepSeek', name: modelId, text: true, vision: true },
    ] })
    const pref = (await request('GET', '/preferences', 200)).json()
    expect(pref.aiEnabled).toBe(false)
    await request('PATCH', '/preferences', 200, { baseVersion: pref.version, aiEnabled: true, textModelId: modelId })
    const { sourceId, version } = (await request('POST', '/sources', 201, {
      kind: 'text', text: '甲' + value + 'PRIVATE-unselected',
    })).json<SourceReceipt>()
    const scope: PreviewRequest = { modelId, context: '', targetVersions: [],
      sourceRefs: [{ sourceId, version, locator: { kind: 'text', start: 1, end: 5 } }] }
    async function submit(expected: 'succeeded' | 'failed', count: number) {
      const preview = (await request('POST', '/ai/previews', 200, scope)).json<ModelPreview>()
      expect(preview.renderedInputs).toEqual({ context: '', items: [{ kind: 'text', text: value }] })
      expect(send).toHaveBeenCalledTimes(count - 1)
      const proof = { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
      const key = randomUUID()
      const dispatch = async () => (await request('POST', '/ai/jobs', 202, proof, key)).json<ModelJob>()
      const { jobId } = await dispatch()
      const read = async () => (await request('GET', '/jobs/' + jobId, 200)).json<ModelJob>()
      await expect.poll(async () => (await read()).status).toBe(expected)
      expect((await dispatch()).jobId).toBe(jobId)
      await request('POST', '/ai/jobs', 400, proof)
      expect(send).toHaveBeenCalledTimes(count)
      const raw = String(send.mock.calls[count - 1]![1]!.body)
      expect(raw).not.toContain('PRIVATE')
      expect(raw).not.toContain(sourceId)
      expect(JSON.parse(raw).messages[1].content).toStrictEqual([
        { type: 'text', text: JSON.stringify({ index: 0, text: value }) },
      ])
      return read()
    }
    const first = await submit('succeeded', 1)
    const path = '/ai/jobs/' + first.jobId + '/suggestions'
    await request('GET', path, 404, undefined, randomUUID(), beta)
    expect((await request('GET', path, 200)).json()).toStrictEqual({ transcript: value, suggestions: [
      { id: expect.any(String), value, role: 'observation', reason: '原文', uncertain: false, sourceRefs: scope.sourceRefs },
    ] })
    const second = await submit('failed', 2)
    expect(second.failure).toBe('quota')
    await request('GET', '/ai/jobs/' + second.jobId + '/suggestions', 409)
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    try {
      await app.close()
      await fixture.owner.query('DELETE FROM model_jobs WHERE space_id = $1', [alpha.spaceId])
    } finally { await fixture.close() }
  }
})
