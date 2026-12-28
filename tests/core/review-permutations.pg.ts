import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, PreviewRequest } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { BindingDetail, RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { BatchAdoption, FieldAdoption } from '../../contracts/review-adoption.ts'
import { matchesReviewFields, type ReviewFields } from '../../contracts/review-fields.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import {
  ALL_SIX_TIME_PERMUTATIONS, buildTextLineScope, CANONICAL_TIME_LINES, type TimePermutationFixture,
} from '../scenarios/c/normalize/fixtures.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type User = Fixture['alpha']
type Role = 'timepoint' | 'duration' | 'plan'
const slots = ['plan', 'duration', 'timepoint'] as const
const labels = { timepoint: '读数时点', duration: '实际时长', plan: '计划时长' }
const raw = { timepoint: '10', duration: '25', plan: '30' }
const model = { modelId: ALL_SIX_TIME_PERMUTATIONS[0]!.scope.modelId, service: '离线替身',
  name: '合成时间核对', text: true, vision: false }
const app = createServer()
const keys = new Set<string>()
const preferences = new Map<string, Preferences>()
const definitions = new Map<string, Record<Role, string>>()
const dispatched: string[] = []
const lifetime = new AbortController()
let f: Fixture
let pending = Promise.resolve()

// Keep in-flight operations away from cleanup even if a test times out.
function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    pending = work.catch(() => {})
    return work
  }
}

async function send<T>(user: User, path: string, status: number, payload?: object, key: string | null = randomUUID()) {
  lifetime.signal.throwIfAborted()
  const operation = payload && key
  if (operation) keys.add(operation)
  const reply = await app.inject({
    method: !payload ? 'GET' : path === '/preferences' ? 'PATCH' : 'POST',
    url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf,
      ...(operation && { 'idempotency-key': operation }) },
  })
  expect(reply.statusCode, path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.body).not.toMatch(/第 10 分钟|本次共|下次计划/)
  return reply.json<T>()
}

beforeAll(phase(async () => { f = await sourceFixture() }))
beforeAll(phase(async () => {
  const { pool, origin, storage, limits } = f
  const deployments = createDeployments([{ model, revision: 'synthetic-time', adapter: async input => {
    const fixture = ALL_SIX_TIME_PERMUTATIONS.find(row => isDeepStrictEqual(row.renderedInputs, input))
    if (!fixture) throw new Error('Unexpected selection outside the six frozen permutations')
    dispatched.push(fixture.id)
    return fixture.responses.wellLabeledShuffledJson
  } }])
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, storage, limits, deployments })
  await app.ready()
  expect(new Set(ALL_SIX_TIME_PERMUTATIONS.map(row => row.fullText)).size).toBe(6)
  // Two authorized jobs per order. Keep the default per-space rate limit.
  for (const user of [f.alpha, f.beta]) {
    const original = await send<Preferences>(user, '/preferences', 200)
    preferences.set(user.spaceId, original)
    await send(user, '/preferences', 200, { baseVersion: original.version, aiEnabled: true, textModelId: model.modelId })
    async function define(role: Role) {
      const definition = { label: labels[role], meaning: labels[role], subject: 'B 组', method: '计时',
        role: role === 'plan' ? 'planned' : 'actual', input: { kind: 'quantity', unit: '分钟' } }
      return (await send<FieldVersion>(user, '/field-definitions', 201, { definition })).fieldVersionId
    }
    definitions.set(user.spaceId, {
      timepoint: await define('timepoint'), duration: await define('duration'), plan: await define('plan'),
    })
  }
}))

afterAll(async () => {
  lifetime.abort()
  await pending
  try {
    await app.close()
    if (!f) return
    for (const alpha of [f.alpha, f.beta]) {
      const space = [alpha.spaceId]
      await f.owner.query('DELETE FROM model_jobs WHERE space_id=$1', space)
      const children = await f.owner.query<{ operation_id: string }>('SELECT operation_id FROM revisions WHERE space_id=$1', space)
      for (const row of children.rows) keys.add(row.operation_id)
      await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
      await f.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
      await f.owner.query('DELETE FROM runs WHERE space_id=$1', space)
      const old = preferences.get(alpha.spaceId)
      if (old) await f.owner.query('UPDATE preferences SET version=$2,ai_enabled=$3,text_model_id=$4,vision_model_id=$5 WHERE space_id=$1',
        [alpha.spaceId, old.version, old.aiEnabled, old.textModelId, old.visionModelId])
      await clearSynthetic({ ...f, alpha }, [...keys])
    }
  } finally { await f?.close() }
})

async function exercise(user: User, fixture: TimePermutationFixture) {
  const start = dispatched.length
  const ids = definitions.get(user.spaceId)!
  const { sourceId } = await send<SourceReceipt>(user, '/sources', 201, { kind: 'text', text: fixture.fullText })
  const { version } = await send<SourceReceipt>(user, '/sources/' + sourceId + '/versions', 201,
    { baseVersion: 1, change: { kind: 'note', note: '核对文字版本' } })
  expect(version).toBe(2)
  const { scope } = buildTextLineScope({ lines: fixture.lines, sourceId, version, modelId: model.modelId })
  const record = { kind: 'experiment', execution: 'ended', confirmExecution: true, body: '合成计时记录',
    sourceRefs: scope.sourceRefs }
  const empty: RecordBindings = { fields: slots.map(role => ({ fieldVersionId: ids[role] })) }
  const initial = await send<RecordReceipt>(user, '/records', 201, { record, bindings: empty })
  expect(initial.version).toBe(1)
  expect(initial.runId).toBeTruthy()
  const path = '/records/' + initial.recordId

  // Resolve by the canonical text, not the returned role, array position or
  // the destination order. Verify the selected code points independently.
  function sourceFor(role: Role) {
    const text = CANONICAL_TIME_LINES.find(row => row.expectedRole === role)!.text
    const ref = scope.sourceRefs[fixture.lines.indexOf(text)]!
    if (ref.locator.kind !== 'text') throw new Error('Expected a text range')
    expect(Array.from(fixture.fullText).slice(ref.locator.start, ref.locator.end).join('')).toBe(text)
    return { text, ref }
  }
  function expected(includePlan: boolean): RecordBindings {
    return { fields: slots.map((role): RecordBindings['fields'][number] => {
      const fieldVersionId = ids[role]
      if (!includePlan && role === 'plan') return { fieldVersionId }
      return { fieldVersionId, entry: {
        fieldVersionId, status: 'confirmed', disputed: false, role: role === 'plan' ? 'planned' : 'actual',
        ...(role !== 'plan' && { runId: initial.runId! }), evidence: [sourceFor(role).ref],
        value: { kind: 'quantity', raw: raw[role], unit: '分钟' },
      } }
    }) }
  }
  async function fields(at: RecordReceipt, bindings: RecordBindings, historical = false) {
    const url = path + '/fields' + (historical ? '?version=' + at.version : '')
    const detail = await send<BindingDetail>(user, url, 200)
    expect(detail).toMatchObject({ recordId: at.recordId, version: at.version, revisionId: at.revisionId })
    expect(detail.bindings).toStrictEqual(bindings)
  }

  async function review(at: RecordReceipt) {
    const selection: PreviewRequest = { ...scope, targetVersions: [{ recordId: at.recordId, version: at.version }] }
    const before = dispatched.length
    const preview = await send<ModelPreview>(user, '/ai/previews', 200, selection, null)
    expect(preview.renderedInputs).toStrictEqual(fixture.renderedInputs)
    expect(dispatched).toHaveLength(before)
    let job = await send<ModelJob>(user, '/ai/jobs', 202, {
      previewId: preview.previewId, scopeDigest: preview.scopeDigest,
    })
    while (job.status === 'running' || job.status === 'queued') {
      await setImmediate()
      job = await send<ModelJob>(user, '/jobs/' + job.jobId, 200)
    }
    expect(job.status).toBe('succeeded')
    expect(dispatched.slice(before)).toEqual([fixture.id])
    const base = '/ai/jobs/' + job.jobId
    const result = await send<ModelSuggestions>(user, base + '/review', 200, selection, null)
    expect(result.suggestions).toHaveLength(3)
    const options = await send<ReviewFields>(user, base + '/fields', 200, selection, null)
    expect(matchesReviewFields(options, job.jobId, selection, result)).toBe(true)
    expect(options.target).toStrictEqual(at)
    function choose(role: Role) {
      const { text, ref } = sourceFor(role)
      const row = result.suggestions.find(s => s.value === text)
      expect(row).toMatchObject({ role, uncertain: false, sourceRefs: [ref] })
      const choice = { suggestionId: row!.id, fieldVersionId: ids[role] }
      for (const slot of slots) {
        const state = slot !== role ? 'manual' : at.version === 2 && role !== 'plan' ? 'same' : 'new'
        expect(options.pairs).toContainEqual({ ...choice, fieldVersionId: ids[slot], state })
      }
      return choice
    }
    const batch: BatchAdoption = { scope: selection, decision: {
      choices: [choose('timepoint'), choose('duration')], reason: '核对读数时点与本次实际时长', confirmed: true,
    } }
    const plan: FieldAdoption = { scope: selection, decision: {
      ...choose('plan'), action: 'accept', reason: '下次计划单独核对，未实际执行',
    } }
    return { base, preview, plan, batch }
  }

  const first = await review(initial)
  await fields(initial, empty)
  const batchKey = randomUUID(), planKey = randomUUID()
  const saveBatch = () => send<RecordReceipt>(user, first.base + '/adopt-batch', 200, first.batch, batchKey)
  const actual = await saveBatch()
  expect(actual).toMatchObject({ recordId: initial.recordId, runId: initial.runId, version: 2 })
  const onlyActual = expected(false)
  await fields(actual, onlyActual)
  const stale = async (url: string, body: object, code: string) =>
    expect(await send(user, url, 409, body)).toMatchObject({ error: { code } })
  await stale(first.base + '/adopt', first.plan, 'VERSION_CONFLICT')
  await fields(actual, onlyActual)

  const next = await review(actual)
  expect(next.base).not.toBe(first.base)
  expect(next.preview.previewId).not.toBe(first.preview.previewId)
  expect(next.preview.scopeDigest).not.toBe(first.preview.scopeDigest)
  await stale(first.base + '/adopt', { ...first.plan, scope: next.plan.scope }, 'VERSION_CONFLICT')
  await stale(next.base + '/adopt-batch', next.batch, 'STALE_PREVIEW')
  await fields(actual, onlyActual)
  const savePlan = () => send<RecordReceipt>(user, next.base + '/adopt', 200, next.plan, planKey)
  const final = await savePlan()
  expect(final).toMatchObject({ recordId: initial.recordId, runId: initial.runId, version: 3 })
  expect(new Set([initial, actual, final].map(row => row.revisionId)).size).toBe(3)
  expect(await savePlan()).toStrictEqual(final)
  expect(await saveBatch()).toStrictEqual(actual)
  await stale(first.base + '/adopt-batch', first.batch, 'VERSION_CONFLICT')
  const complete = expected(true)
  await fields(initial, empty, true)
  await fields(actual, onlyActual, true)
  await fields(final, complete, true)
  await fields(final, complete)
  const revisions = await send<{ items: unknown[] }>(user, path + '/revisions', 200)
  expect(revisions.items).toMatchObject([
    { action: 'create', snapshot: { ...initial, sourceRefs: scope.sourceRefs } },
    { action: 'edit', reason: first.batch.decision.reason, snapshot: { ...actual, sourceRefs: scope.sourceRefs } },
    { action: 'edit', reason: next.plan.decision.reason, snapshot: { ...final, sourceRefs: scope.sourceRefs } },
  ])
  expect(dispatched.slice(start)).toEqual([fixture.id, fixture.id])
}

for (const [i, fixture] of ALL_SIX_TIME_PERMUTATIONS.entries()) {
  test('AC24 · three committed time fields · ' + fixture.id, phase(() => exercise(i % 2 ? f.beta : f.alpha, fixture)))
}
