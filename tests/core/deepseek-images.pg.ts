import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, PreviewRequest } from '../../contracts/model-preview.ts'
import { trialDeployments } from '../../server/src/ai/trial-deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { sourceFixture } from './source-fixture.ts'

const modelId = 'deepseek-flash'
const app = createServer()
const send = vi.fn<typeof fetch>()
let fixture: Awaited<ReturnType<typeof sourceFixture>>

async function request(path: string, status: number, payload?: object, actor = fixture.alpha) {
  const method = Buffer.isBuffer(payload) ? 'PUT' : !payload ? 'GET' : path === '/preferences' ? 'PATCH' : 'POST'
  const reply = await app.inject({ method, url: '/api/v1' + path, headers: {
    origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
    ...(payload && path !== '/ai/previews' && { 'idempotency-key': randomUUID() }),
    ...(method === 'PUT' && { 'content-type': 'application/octet-stream' }),
  }, ...(payload && { payload }) })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  expect(reply.body).not.toMatch(/PRIVATE|Bearer |api\.deepseek\.com/)
  return reply
}

beforeAll(async () => {
  fixture = await sourceFixture()
  const { pool, origin, limits, storage } = fixture
  const deployments = trialDeployments({ ELN_DEEPSEEK_MODEL: modelId, DEEPSEEK_API_KEY: 'PRIVATE-synthetic' }, send)
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
  await app.ready()
  const pref = (await request('/preferences', 200)).json()
  await request('/preferences', 200, {
    baseVersion: pref.version, aiEnabled: true, textModelId: modelId, visionModelId: modelId,
  })
  expect(send).not.toHaveBeenCalled()
})

beforeEach(() => { send.mockReset() })

afterAll(async () => {
  try {
    await app.close()
    if (fixture) await fixture.owner.query('DELETE FROM model_jobs WHERE space_id = $1', [fixture.alpha.spaceId])
  } finally { await fixture?.close() }
})

async function upload(pages: Buffer[]) {
  const files = pages.map((data, index) => ({
    localFileId: randomUUID(), name: 'PRIVATE-' + index + '.png', mediaType: 'image/png',
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  }))
  const { sourceId, version, files: slots } = (await request('/sources', 201,
    { kind: 'managed', files })).json<SourceReceipt>()
  expect(slots.map(s => s.localFileId)).toEqual(files.map(f => f.localFileId))
  for (const [i, slot] of slots.entries()) {
    const saved = (await request('/sources/' + sourceId + '/files/' + slot.fileId, 200, pages[i]!)).json<SourceReceipt>()
    expect(saved.files[i]).toMatchObject({ fileId: slot.fileId, state: 'verified' })
  }
  return { sourceId, version }
}

const rgb = (...ids: number[]) => Buffer.from(ids.flatMap(i => [i + 1, 180 - i, 37 + i]))

async function selectedImage(preview: ModelPreview, index: number, width: number, height: number, pixels: Buffer) {
  const item = preview.renderedInputs.items[index]
  if (item?.kind !== 'image') throw new Error('Missing selected image')
  const encoded = Buffer.from(item.pngBase64, 'base64')
  const image = sharp(encoded)
  const meta = await image.metadata()
  expect(meta).toMatchObject({ format: 'png', width, height, channels: 3, hasAlpha: false })
  expect(meta.exif).toBeUndefined()
  expect(encoded.includes('PRIVATE')).toBe(false)
  expect(await image.raw().toBuffer()).toEqual(pixels)
  return { type: 'image_url', image_url: { url: 'data:image/png;base64,' + item.pngBase64 } }
}

test('DeepSeek sends only the confirmed page, text and crop and resolves reversed indices in the owning account', async () => {
  const png = (data: Buffer) => sharp(data, { raw: { width: 4, height: 2, channels: 3 } })
    .withExifMerge({ IFD0: { Artist: 'PRIVATE-metadata' } }).png().toBuffer()
  const full = rgb(10, 11, 12, 13, 14, 15, 16, 17)
  const pages = [await png(rgb(0, 1, 2, 3, 4, 5, 6, 7)), await png(full)]
  for (const page of pages) expect((await sharp(page).metadata()).exif?.includes('PRIVATE-metadata')).toBe(true)
  const managed = await upload(pages)
  const { sourceId, version } = (await request('/sources', 201,
    { kind: 'text', text: '甲🧪乙PRIVATE-unselected' })).json<SourceReceipt>()
  const scope: PreviewRequest = { modelId, context: '合成说明', targetVersions: [], sourceRefs: [
    { ...managed, locator: { kind: 'page', page: 2 } },
    { sourceId, version, locator: { kind: 'text', start: 1, end: 3 } },
    { ...managed, locator: { kind: 'region', page: 1, x: 0.25, y: 0.5, w: 0.5, h: 0.5 } },
  ] }
  const preview = (await request('/ai/previews', 200, scope)).json<ModelPreview>()
  expect(preview.renderedInputs.context).toBe(scope.context)
  expect(preview.renderedInputs.items).toHaveLength(3)
  expect(preview.renderedInputs.items[1]).toEqual({ kind: 'text', text: '🧪乙' })
  const whole = await selectedImage(preview, 0, 4, 2, full)
  const crop = await selectedImage(preview, 2, 2, 1, rgb(5, 6))
  const proof = { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
  await request('/ai/jobs', 400, proof, fixture.beta)
  expect(send).not.toHaveBeenCalled()

  const transcript = '合成图文'
  const suggestions = [
    { inputIndices: [2], value: '局部候选' }, { inputIndices: [1], value: '🧪乙' },
    { inputIndices: [0], value: '整页候选' }, { inputIndices: [2, 1, 0], value: '合并候选' },
  ].map(item => ({ ...item, role: 'observation', reason: '合成依据', uncertain: false }))
  const content = JSON.stringify({ transcript, suggestions })
  send.mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] }))
  const { jobId } = (await request('/ai/jobs', 202, proof)).json<ModelJob>()
  await expect.poll(async () => (await request('/jobs/' + jobId, 200)).json<ModelJob>().status).toBe('succeeded')
  expect(send).toHaveBeenCalledTimes(1)
  const [url, options] = send.mock.calls[0]!
  expect(url).toBe('https://api.deepseek.com/chat/completions')
  const raw = String(options!.body)
  for (const excluded of ['PRIVATE', 'sourceId', 'locator', sourceId, managed.sourceId, preview.previewId,
    preview.scopeDigest, fixture.alpha.spaceId, ...pages.map(p => p.toString('base64'))]) expect(raw).not.toContain(excluded)
  const body = JSON.parse(raw)
  expect(body.model).toBe(modelId)
  expect(body.messages).toStrictEqual([
    { role: 'system', content: expect.any(String) },
    { role: 'user', content: [
      { type: 'text', text: JSON.stringify({ context: scope.context }) },
      { type: 'text', text: JSON.stringify({ index: 0, image: true }) }, whole,
      { type: 'text', text: JSON.stringify({ index: 1, text: '🧪乙' }) },
      { type: 'text', text: JSON.stringify({ index: 2, image: true }) }, crop,
    ] },
  ])

  const path = '/ai/jobs/' + jobId + '/suggestions'
  await request('/jobs/' + jobId, 404, undefined, fixture.beta)
  await request(path, 404, undefined, fixture.beta)
  expect((await request(path, 200)).json()).toStrictEqual({ transcript,
    suggestions: suggestions.map(({ inputIndices, ...item }) => ({
      ...item, id: expect.any(String), sourceRefs: inputIndices.map(i => scope.sourceRefs[i]),
    })),
  })
  expect(send).toHaveBeenCalledTimes(1)
})

test('DeepSeek refuses a compact 8193-wide PNG at preview while accepting 8192, without dispatch', async () => {
  const png = (width: number) => sharp({ create: { width, height: 2, channels: 3, background: 'white' } }).png().toBuffer()
  const managed = await upload([await png(8192), await png(8193)])
  const scope = (page: number): PreviewRequest => ({ modelId, context: '', targetVersions: [],
    sourceRefs: [{ ...managed, locator: { kind: 'page', page } }],
  })
  // The wider source is readable. The limit applies to the approved pixels, not the stored original.
  const allowed = scope(1)
  allowed.sourceRefs.push({ ...managed, locator: { kind: 'region', page: 2, x: 0, y: 0, w: 0.5, h: 1 } })
  const preview = (await request('/ai/previews', 200, allowed)).json<ModelPreview>()
  const widths = await Promise.all(preview.renderedInputs.items.map(async item => {
    if (item.kind !== 'image') throw new Error('Missing image')
    return (await sharp(Buffer.from(item.pngBase64, 'base64')).metadata()).width
  }))
  expect(widths).toEqual([8192, 4096])
  const denied = await request('/ai/previews', 400, scope(2))
  expect(denied.json()).toMatchObject({ error: { code: 'INVALID_INPUT', retryable: false } })
  expect(send).not.toHaveBeenCalled()
})
