import { expect, test, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { attemptModel } from './attempt.ts'
import { trialDeployments } from './trial-deployments.ts'
import { previewStore } from './previews.ts'

const primary = 'deepseek-flash'
const comparison = 'gpt-5.4-mini'
const env = { ELN_DEEPSEEK_MODEL: primary, DEEPSEEK_API_KEY: 'synthetic-main',
  ELN_OPENAI_MODEL: comparison, OPENAI_API_KEY: 'synthetic-comparison' }
const signal = new AbortController().signal
const current = async () => true

test('the comparison service is optional, explicitly enabled and never selected in place of DeepSeek', () => {
  const send = vi.fn<typeof fetch>()
  expect(trialDeployments({ ...env, ELN_OPENAI_MODEL: '' }, send).resolve(comparison)).toBeUndefined()
  expect(() => trialDeployments({ ...env, ELN_DEEPSEEK_MODEL: '' }, send)).toThrow(/^INVALID_DEEPSEEK_MODEL$/)
  expect(() => trialDeployments({ ...env, ELN_OPENAI_MODEL: 'other' }, send)).toThrow(/^INVALID_OPENAI_MODEL$/)
  expect(() => trialDeployments({ ...env, OPENAI_API_KEY: '' }, send)).toThrow(/^MISSING_OPENAI_CONFIGURATION$/)
  expect(trialDeployments(env, send).list().items.map(m => [m.service, m.modelId])).toEqual([
    ['DeepSeek', primary], ['OpenAI', comparison],
  ])
  expect(send).not.toHaveBeenCalled()
})

test('switching providers requires a fresh preview, with identical selected pixels and separate credentials', async () => {
  const reply = () => Response.json({ choices: [{ finish_reason: 'stop', message: {
    role: 'assistant', content: JSON.stringify({ transcript: '合成', suggestions: [] }),
  } }] })
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply())
  const deployments = trialDeployments(env, send)
  const sourceId = randomUUID()
  const principal = { userId: randomUUID(), sessionId: randomUUID(), spaceId: randomUUID(), enabled: true }
  const store = previewStore()
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: 'white' } }).png().toBuffer()
  async function prepare(modelId: string, preferencesVersion: number) {
    const request: PreviewRequest = { modelId, context: '合成说明', targetVersions: [],
      sourceRefs: [{ sourceId, version: 1, locator: { kind: 'page', page: 1 } }] }
    const { adapter, revision, model } = deployments.resolve(modelId)!
    const auth = { ...principal, model, deploymentRevision: revision, preferencesVersion }
    const { previewId, scopeDigest } = await store.prepare(auth, request, async () => ({ kind: 'image', page: 1, bytes }), signal)
    const proof = { previewId, scopeDigest }
    const dispatch = async () => attemptModel(await store.take(auth, proof, current, signal), adapter, signal, 10000, current)
    return { auth, proof, dispatch }
  }
  expect(await (await prepare(primary, 1)).dispatch()).toEqual({ status: 'failed', failure: 'unavailable' })
  expect(send).toHaveBeenCalledTimes(1)
  const old = await prepare(primary, 1)
  const binding = deployments.resolve(comparison)!
  await expect(store.take({ ...old.auth, model: binding.model, deploymentRevision: binding.revision, preferencesVersion: 2 },
    old.proof, current, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  const fresh = await prepare(comparison, 2)
  expect(send).toHaveBeenCalledTimes(1)
  expect((await fresh.dispatch()).status).toBe('succeeded')
  const [[firstUrl, main], [secondUrl, other]] = send.mock.calls as [Parameters<typeof fetch>, Parameters<typeof fetch>]
  expect(firstUrl).toBe('https://api.deepseek.com/chat/completions')
  expect(secondUrl).toBe('https://api.openai.com/v1/chat/completions')
  expect(main!.headers).toMatchObject({ Authorization: 'Bearer synthetic-main' })
  expect(other!.headers).toMatchObject({ Authorization: 'Bearer synthetic-comparison' })
  const first = JSON.parse(String(main!.body))
  expect(first.messages[1].content[2].image_url.url).toMatch(/^data:image\/png;base64,/)
  expect(JSON.parse(String(other!.body))).toStrictEqual({ model: comparison, stream: false, store: false,
    reasoning_effort: 'none', max_completion_tokens: 4096, response_format: { type: 'json_object' }, messages: first.messages })
  expect((await (await prepare(primary, 3)).dispatch()).status).toBe('succeeded')
  expect(await (await prepare(comparison, 4)).dispatch()).toEqual({ status: 'failed', failure: 'quota' })
  expect(send).toHaveBeenCalledTimes(3)
})

test('oversize DeepSeek images are rejected before spending a trial request, without resizing approved pixels', async () => {
  const send = vi.fn<typeof fetch>()
  const { adapter } = trialDeployments(env, send).resolve(primary)!
  for (const [width, count] of [[8193, 1], [4097, 15]] as const) {
    const png = await sharp({ create: { width, height: 2, channels: 3, background: 'white' } }).png().toBuffer()
    const image = { kind: 'image' as const, pngBase64: png.toString('base64') }
    await expect(adapter({ context: '', items: Array(count).fill(image) }, signal)).rejects.toThrow('INVALID_MODEL_INPUT')
  }
  expect(send).not.toHaveBeenCalled()
})
