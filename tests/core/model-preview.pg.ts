import { createHash, randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import { modelPreview, type ModelPreview, type PreviewRequest } from '../../contracts/model-preview.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Actor = Fixture['alpha']
const endpoint = '/ai/previews'
const modelId = 'local-both'
const app = createServer()
let fixture: Fixture
let calls = 0

beforeAll(async () => {
  // sourceFixture sets up identityFixture(storage) and two authenticated accounts.
  // Reuse its pool and storage, keeping both deployments local to this second host.
  fixture = await sourceFixture()
  const { pool, origin, limits, storage } = fixture
  const deployments = createDeployments([modelId, 'local-other'].map(id => ({
    model: { modelId: id, name: id, service: '合成替身', text: true, vision: true },
    revision: 'private-deployment-revision',
    adapter: async () => { calls++; throw new Error('preview must not dispatch') },
  })))
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
  await app.ready()
})

afterAll(async () => {
  try { await app.close() } finally { await fixture?.close() }
  expect(calls).toBe(0)
})

async function request(path: string, status: number, actor: Actor | null, payload?: object, patch = false) {
  const method = patch ? 'PATCH' : Buffer.isBuffer(payload) ? 'PUT' : payload ? 'POST' : 'GET'
  const reply = await app.inject({
    method, url: '/api/v1' + path, headers: {
      origin: fixture.origin,
      ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }),
      ...(payload && path !== endpoint && path !== '/trash/preview' && { 'idempotency-key': randomUUID() }),
      ...(method === 'PUT' && { 'content-type': 'application/octet-stream' }),
    }, ...(payload && { payload }),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  expect(calls).toBe(0)
  if (path === endpoint && status === 400) {
    expect(reply.json()).toEqual({ error: {
      code: 'INVALID_INPUT', requestId: expect.any(String), retryable: false, message: '请求未完成，请检查输入和权限',
    } })
  }
  return reply
}

async function select(actor: Actor, enabled = true, visionModelId = modelId) {
  const pref = (await request('/preferences', 200, actor)).json<Preferences>()
  const edit = { aiEnabled: enabled, textModelId: modelId, visionModelId }
  const result = await request('/preferences', 200, actor, { baseVersion: pref.version, ...edit }, true)
  expect(result.json()).toMatchObject(edit)
}

async function textScope(actor: Actor): Promise<PreviewRequest> {
  const source = (await request('/sources', 201, actor,
    { kind: 'text', text: '甲🧪 乙\n未选全文' })).json<SourceReceipt>()
  const record = (await request('/records', 201, actor, { kind: 'note', body: '未选记录' })).json<RecordReceipt>()
  return {
    modelId, context: '用户选择的上下文',
    sourceRefs: [{ sourceId: source.sourceId, version: source.version, locator: { kind: 'text', start: 1, end: 5 } }],
    targetVersions: [{ recordId: record.recordId, version: record.version }],
  }
}

async function preview(actor: Actor, scope: PreviewRequest) {
  const reply = await request(endpoint, 200, actor, scope)
  const result = reply.json<ModelPreview>()
  expect(Check(modelPreview, result)).toBe(true)
  expect(result.modelId).toBe(scope.modelId)
  expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now())
  for (const privateValue of [actor.spaceId, '未选全文', '未选记录', 'private-deployment-revision',
    ...scope.sourceRefs.map(ref => ref.sourceId), ...scope.targetVersions.map(ref => ref.recordId)]) {
    expect(reply.body).not.toContain(privateValue)
  }
  return result
}

test('K6 requires a bound web session and the chosen model in the current account, even without dispatch', async () => {
  const { alpha, beta } = fixture
  const scope = await textScope(alpha)
  const other = await textScope(beta)
  await request(endpoint, 401, null, scope)
  await request(endpoint, 403, { ...alpha, csrf: beta.csrf }, scope)
  await select(alpha, false)
  await request(endpoint, 400, alpha, scope)
  await select(alpha)
  const shown = await preview(alpha, scope)
  expect(shown.renderedInputs).toEqual({ context: scope.context, items: [{ kind: 'text', text: '🧪 乙\n' }] })
  const repeat = await preview(alpha, scope)
  expect(repeat.previewId).not.toBe(shown.previewId)
  expect(repeat.scopeDigest).not.toBe(shown.scopeDigest)
  await request(endpoint, 400, alpha, { ...scope, modelId: 'local-other' })
  await request(endpoint, 400, alpha, { ...scope, modelId: 'not-deployed' })
  await request(endpoint, 400, alpha, { ...scope, spaceId: beta.spaceId })
  await select(beta)
  await preview(beta, other)
  await request(endpoint, 400, beta, { ...other, sourceRefs: scope.sourceRefs })
  await request(endpoint, 400, beta, { ...other, targetVersions: scope.targetVersions })
  await select(alpha, false)
  await request(endpoint, 400, alpha, scope)
  await preview(beta, other)
})

test('K6 renders only the authorized page and pixels, strips metadata and leaves the original intact', async () => {
  const { alpha } = fixture
  await select(alpha)
  const scope = await textScope(alpha)
  const marker = 'SYNTHETIC-METADATA'
  const decoy = await sharp({ create: { width: 4, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer()
  const rgb = (...ids: number[]) => Buffer.from(ids.flatMap(i => [i + 1, 180 - i, 37 + i]))
  const original = await sharp(rgb(0, 1, 2, 3, 4, 5, 6, 7), { raw: { width: 4, height: 2, channels: 3 } })
    .withExifMerge({ IFD0: { Artist: marker } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">' + marker + '</x:xmpmeta>').png().toBuffer()
  const before = await sharp(original).metadata()
  expect(before.exif?.includes(marker)).toBe(true)
  expect(before.xmp?.includes(marker)).toBe(true)
  const bytes = [decoy, original]
  const files = bytes.map((data, i) => ({
    localFileId: randomUUID(), name: 'private-source-' + i + '.png', mediaType: 'image/png',
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  }))
  const { sourceId, version, files: slots } = (await request('/sources', 201, alpha,
    { kind: 'managed', files })).json<SourceReceipt>()
  const locator = { kind: 'region', page: 2, x: 0.25, y: 0.5, w: 0.5, h: 0.5 } as const
  const ref = { sourceId, version, locator }
  const mixed = { ...scope, sourceRefs: [ref, ...scope.sourceRefs] }
  await request(endpoint, 400, alpha, mixed)
  for (const [i, file] of slots.entries()) {
    await request('/sources/' + sourceId + '/files/' + file.fileId, 200, alpha, bytes[i]!)
  }
  await request(endpoint, 400, alpha, { ...scope, sourceRefs: [{ ...ref, locator: { ...locator, page: 3 } }] })
  await request(endpoint, 400, alpha, { ...scope, sourceRefs: [{ sourceId, version }] })
  await select(alpha, true, 'local-other')
  await request(endpoint, 400, alpha, mixed)
  await request(endpoint, 400, alpha, { ...mixed, modelId: 'local-other' })
  await select(alpha)
  const shown = await preview(alpha, mixed)
  expect(shown.renderedInputs).toEqual({ context: scope.context, items: [
    { kind: 'image', pngBase64: expect.any(String) }, { kind: 'text', text: '🧪 乙\n' },
  ] })
  const crop = shown.renderedInputs.items[0]!
  if (crop.kind !== 'image') throw new Error('missing image')
  const png = Buffer.from(crop.pngBase64, 'base64')
  const image = sharp(png)
  const meta = await image.metadata()
  expect(meta).toMatchObject({ format: 'png', width: 2, height: 1, channels: 3, hasAlpha: false })
  for (const field of ['orientation', 'exif', 'icc', 'xmp', 'iptc'] as const) expect(meta[field]).toBeUndefined()
  expect(png.includes(marker)).toBe(false)
  expect(png.includes('private-source-')).toBe(false)
  expect(await image.raw().toBuffer()).toEqual(rgb(5, 6))
  const download = await request('/files/' + slots[1]!.fileId + '/content', 200, alpha)
  expect(download.rawPayload).toEqual(original)
})

test('K6 rejects stale or trashed source and target heads independently without disclosing existence', async () => {
  const { alpha } = fixture
  await select(alpha)
  const scope = await textScope(alpha)
  const source = scope.sourceRefs[0]!, target = scope.targetVersions[0]!
  await preview(alpha, scope)
  const revision = (await request('/sources/' + source.sourceId + '/versions', 201, alpha, {
    baseVersion: source.version, change: { kind: 'derive', source: { kind: 'text', text: '改版合成文字' } },
  })).json<SourceReceipt>()
  await request(endpoint, 400, alpha, scope)
  scope.sourceRefs = [{ ...source, version: revision.version }]
  expect((await preview(alpha, scope)).renderedInputs.items).toEqual([{ kind: 'text', text: '版合成文' }])
  const next = (await request('/records/' + target.recordId, 200, alpha, {
    baseVersion: target.version, changes: { body: '合成修订' },
  }, true)).json<RecordReceipt>()
  await request(endpoint, 400, alpha, scope)
  scope.targetVersions = [{ recordId: next.recordId, version: next.version }]
  await preview(alpha, scope)
  for (const item of [{ kind: 'record', id: target.recordId, version: next.version },
    { kind: 'source', id: source.sourceId, version: revision.version }]) {
    const impact = (await request('/trash/preview', 200, alpha, item)).json()
    const entry = (await request('/trash', 201, alpha, { preview: impact, confirm: true })).json<{ trashId: string }>()
    try {
      await request(endpoint, 400, alpha, scope)
    } finally {
      // Leave no hidden head to block the next fixture's schema rollback if the assertion fails.
      await request('/trash/' + entry.trashId + '/restore', 200, alpha, { confirm: true })
    }
    await preview(alpha, scope)
  }
})
