import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, PreviewRequest, SelectedSource } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { matchesReviewFields, type ReviewFields } from '../../contracts/review-fields.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { bindingDetails } from '../../server/src/fields/revisions.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { read } from '../../server/src/records/store.ts'
import { readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import type { ReviewInput, ReviewSource } from '../../server/src/review/adjudication.ts'
import { detail } from '../../server/src/sources/service.ts'
import { sourceFixture } from './source-fixture.ts'

type Actor = Awaited<ReturnType<typeof sourceFixture>>['alpha']
type Request = { actor?: Actor, key?: string, payload?: object }
const model = { modelId: 'synthetic.review', service: '离线合成', name: '选区原文', text: true, vision: false }

// Same K6 host as model-jobs.pg.ts. Only the adapter is synthetic. It can
// return the selected literal only and has no transport or external settings.
export async function adoptionFixture() {
  const fixture = await sourceFixture()
  const { pool, origin, storage, limits, alpha, beta } = fixture
  const app = createServer()
  const deployments = createDeployments([{
    model, revision: 'synthetic-review-1',
    adapter: async ({ items }) => {
      const [one] = items
      if (items.length !== 1 || one?.kind !== 'text' || !['−1.40 V', '−1.50 V'].includes(one.text)) {
        throw new Error('Unexpected synthetic selection')
      }
      return JSON.stringify({ transcript: one.text, suggestions: [
        { inputIndices: [0], value: one.text, role: 'operation', reason: '原文电位', uncertain: false },
      ] })
    },
  }])

  async function close() {
    try {
      await app.close()
      // Match the rollback guards for 023, 016 and 014, scoped to this synthetic actor.
      const space = [alpha.spaceId]
      await fixture.owner.query('DELETE FROM model_jobs WHERE space_id=$1', space)
      await fixture.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
      await fixture.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
    } finally { await fixture.close() }
  }

  async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number | number[],
    { actor = alpha, key = randomUUID(), payload }: Request = {}) {
    const response = await app.inject({
      method, url: '/api/v1' + path, headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(method !== 'GET' && path !== '/ai/previews' && { 'idempotency-key': key }),
      }, ...(payload && { payload }),
    })
    expect([status].flat(), method + ' ' + path).toContain(response.statusCode)
    expect(response.headers['cache-control']).toBe('no-store')
    if (response.statusCode >= 400) expect(response.json()).toMatchObject({ error: { code: expect.any(String) } })
    if (actor === beta && response.statusCode === 404) {
      expect(response.json().error.code).toBe('NOT_FOUND')
      expect(response.body).not.toMatch(/纸本|Ag\/AgCl|−1\.[45]0|搅拌/)
    }
    return response
  }

  function inventory(who = alpha) {
    return authorized(pool, who.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return readInventory(db, fixture.root, new AbortController().signal)
    })
  }

  // Read current heads, including the exact unlinked range used by a pending
  // suggestion. No record version, field definition or source comes from the adapter.
  function heads(recordId: string, selected: SelectedSource[] = []) {
    return authorized(pool, alpha.cookie.split('=')[1]!, 'web', async (db, { spaceId }) => {
      await enterBusiness(db)
      const record = await read(db, recordId)
      const fields = await bindingDetails(db, record)
      const ids = new Set([...record.sourceRefs, ...selected].map(ref => ref.sourceId))
      const sources: ReviewSource[] = []
      for (const id of ids) sources.push({ spaceId, detail: await detail(db, id) })
      return { spaceId, records: [{ spaceId, record, fields }], sources }
    })
  }

  async function candidate(target: RecordReceipt, ref: SelectedSource, fieldVersionId: string) {
    const { recordId, version } = target
    const scope: PreviewRequest = {
      context: '', modelId: model.modelId, sourceRefs: [ref], targetVersions: [{ recordId, version }],
    }
    const preview = (await send('POST', '/ai/previews', 200, { payload: scope })).json<ModelPreview>()
    const payload = { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
    const { jobId } = (await send('POST', '/ai/jobs', 202, { payload })).json<ModelJob>()
    const job = async () => (await send('GET', '/jobs/' + jobId, 200)).json<ModelJob>()
    await expect.poll(async () => (await job()).status).toMatch(/^(succeeded|failed|cancelled)$/)
    const receipt = await job()
    expect(receipt.status).toBe('succeeded')
    const path = '/ai/jobs/' + jobId
    const suggestions = (await send('POST', path + '/review', 200, { payload: scope })).json<ModelSuggestions>()
    expect(suggestions.suggestions).toMatchObject([{ sourceRefs: [ref], role: 'operation', uncertain: false }])
    const suggestionId = suggestions.suggestions[0]!.id
    const options = (await send('POST', path + '/fields', 200, { payload: scope })).json<ReviewFields>()
    expect(matchesReviewFields(options, jobId, scope, suggestions)).toBe(true)
    expect(options.target).toEqual(target)
    // G22 currently offers manual review for reference-dependent fields.
    // The following explicit alignment is test input, not a product adoption endpoint.
    expect(options.pairs).toContainEqual({ suggestionId, fieldVersionId, state: 'manual' })
    const world = await heads(recordId, scope.sourceRefs)
    const field = world.records[0]!.fields.definitions.find(f => f.fieldVersionId === fieldVersionId)!
    expect(field.definition).toMatchObject({ label: '电位', subject: 'B 组', reference: 'Ag/AgCl', role: 'actual' })
    const input: ReviewInput = {
      ...world, job: { spaceId: world.spaceId, receipt, scope, suggestions },
      alignments: [{ suggestionId, target, field, semantic: 'operation' }],
    }
    return { input, path, scope, decision: {
      jobId, action: 'accept' as const, choices: [{ suggestionId, target, fieldVersionId }], reason: '核对 B 组纸本',
    } }
  }

  try {
    await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
    await app.ready()
    const login = await app.inject({
      method: 'POST', url: '/api/v1/sessions', headers: { origin }, payload: fixture.admin,
    })
    expect(login.statusCode).toBe(200)
    const cookie = login.cookies[0]!
    const peer = { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']), spaceId: alpha.spaceId }
    expect(peer.cookie !== alpha.cookie).toBe(true)
    const { version } = (await send('GET', '/preferences', 200)).json<Preferences>()
    await send('PATCH', '/preferences', 200, {
      payload: { baseVersion: version, aiEnabled: true, textModelId: model.modelId },
    })
    return { alpha, peer, beta, send, candidate, heads, inventory, close }
  } catch (error) {
    await close()
    throw error
  }
}
