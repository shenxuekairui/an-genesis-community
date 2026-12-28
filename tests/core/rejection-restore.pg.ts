import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import {
  isRejectionBasis, isRejectionReceipt, type RejectionBasis, type RejectionHistory, type RejectionReceipt,
} from '../../contracts/review-rejections.ts'
import type { TrashEntry } from '../../contracts/trash.ts'
import type { TrashPreview } from '../../contracts/trash-preview.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized } from '../../server/src/identity/service.ts'
import { scopeHash } from '../../server/src/jobs/model-store.ts'
import { command } from '../../server/src/records/store.ts'
import { makePrivateCopy, readPrivateCopy } from '../../server/src/recovery/private-copy.ts'
import { prepareInventory, readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../server/src/recovery/restore-evidence.ts'
import { requireMatchingVersions } from '../../server/src/recovery/restore-probe.ts'
import { publishInventory } from '../../server/src/recovery/restore-publish.ts'
import { reconcileRestoreEvidence } from '../inspect/restore/index.ts'
import { business, type Actor, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Decision = { authorId: string, operationId: string, reason: string, committedAt: string }
type Rejection = Decision & { rejectionId: string, basis: RejectionBasis, reversal: Decision | null }
type Archive = Inventory & { rejections?: Rejection[] }
const lifetime = new AbortController()
const { signal } = lifetime
const keys = new Set<string>()
let pending = Promise.resolve()
let f: Fixture
let seed: Awaited<ReturnType<typeof seedDecisions>>

// A timed-out phase must not be racing the next phase or teardown.
function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      signal.throwIfAborted()
      return run()
    })
    pending = work.catch(() => {})
    return work
  }
}

beforeAll(phase(async () => { f = await sourceFixture() }))
beforeAll(phase(async () => { seed = await seedDecisions() }))
afterAll(async () => {
  lifetime.abort()
  await pending
  if (!f) return
  try {
    for (const alpha of [f.alpha, f.beta]) {
      for (const table of ['review_rejection_undos', 'review_rejections', 'trash_entries']) {
        await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
      await clearSynthetic({ owner: f.owner, root: f.root, alpha }, [...keys])
    }
  } finally { await f.close() }
})

async function send(user: Actor, path: string, payload: object, status: number, key: string | null = randomUUID()) {
  signal.throwIfAborted()
  if (key) keys.add(key)
  const reply = await f.app.inject({
    method: path.startsWith('/records/') ? 'PATCH' : 'POST', url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf, ...(key && { 'idempotency-key': key }) },
  })
  expect(reply.statusCode, path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.body).not.toMatch(/合成拒绝|合成撤销|合成原文/)
  return reply
}

const historyPath = '/review/rejections/history'
const undo = (id: string) => '/review/rejections/' + id + '/undo'
const inventory = (user: Actor) => business(f, user, ({ db }) => readInventory(db, f.root, signal))
async function history(user: Actor) {
  const result = (await send(user, historyPath, {}, 200, null)).json<RejectionHistory>()
  expect(result.next).toBeNull()
  for (const item of result.items) expect(isRejectionReceipt(item)).toBe(true)
  return result.items
}

async function seedDecisions() {
  const { alpha } = f
  const { sourceId } = (await send(alpha, '/sources', { kind: 'text', text: '合成原文甲段乙段' }, 201)).json<SourceReceipt>()
  const sourceRefs = [4, 6].map(start => ({ sourceId, version: 1, locator: { kind: 'text' as const, start, end: start + 2 } }))
  const { recordId } = (await send(alpha, '/records', {
    kind: 'note', body: '合成核对记录', sourceRefs,
  }, 201)).json<RecordReceipt>()
  const targetRef = { recordId, version: 1 }
  const jobId = randomUUID()
  const digest = scopeHash({ modelId: 'history', context: '', sourceRefs, targetVersions: [targetRef] })
  // Two origins within one API millisecond. Keep the real operation envelopes
  // but do not create, dispatch or restore any model job.
  const stamp = new Date().toISOString().slice(0, 23)
  async function insert(index: number, suffix: string) {
    const rejectionId = randomUUID(), suggestionId = randomUUID()
    const basis = { sourceRefs: [sourceRefs[index]!], targetRef }
    expect(isRejectionBasis(basis)).toBe(true)
    const reason = '合成拒绝' + index, committedAt = stamp + suffix + 'Z'
    const proof = { scopeHash: digest, suggestionId, reasonHash: createHash('sha256').update(reason).digest('hex') }
    const row = await business(f, alpha, async ctx => {
      keys.add(ctx.operation)
      await command(ctx, 'POST /api/v1/ai/jobs/' + jobId + '/reject', proof, async () => {
        await ctx.db.query(`INSERT INTO review_rejections
          (space_id,id,job_id,suggestion_id,basis,reason,author_id,operation_id,committed_at)
          VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,$8)`,
        [rejectionId, jobId, suggestionId, basis, reason, ctx.actor.id, ctx.operation, committedAt])
        return { rejectionId }
      })
      return { rejectionId, basis, reason, authorId: ctx.actor.id, operationId: ctx.operation, committedAt }
    })
    return { row, origin: { jobId, suggestionId } }
  }
  const prior = await insert(0, '123'), active = await insert(1, '789')
  const reason = '合成撤销甲段', operationId = randomUUID()
  const reversed = (await send(alpha, undo(prior.row.rejectionId), { reason, confirmed: true }, 200, operationId))
    .json<RejectionReceipt>()
  expect(reversed).toStrictEqual({
    rejectionId: prior.row.rejectionId, basis: prior.row.basis, reason: prior.row.reason,
    recordedAt: stamp + 'Z', origin: prior.origin, reversal: { reason, recordedAt: expect.any(String) },
  })
  // Neither of the two current heads should replace the saved v1 references.
  await send(alpha, '/records/' + recordId, {
    baseVersion: 1, changes: { body: '合成后续记录', sourceRefs: [] }, reason: '仅保留历史关联',
  }, 200)
  await send(alpha, '/sources/' + sourceId + '/versions', { baseVersion: 1, change: { kind: 'note', note: '合成补记' } }, 201)
  const items = await history(alpha)
  expect(items).toStrictEqual([{
    rejectionId: active.row.rejectionId, basis: active.row.basis, reason: active.row.reason,
    recordedAt: stamp + 'Z', origin: active.origin, reversal: null,
  }, reversed])
  return { active: active.row, prior: prior.row, reversal: { reason, operationId }, items, sourceId, recordId }
}

test('029 refuses a nonempty downgrade and preserves both decisions', phase(async () => {
  const local = cluster('test')
  try {
    await expect(migrate(local, 28)).rejects.toThrow('Cannot roll back nonempty review rejections')
  } finally { await migrate(local) }
  expect(await history(f.alpha)).toStrictEqual(seed.items)
}))

// Check the host receipt's isolation before publishing only the verified
// text inventory under the destination account's own lock.
async function backup() {
  const root = await realpath(await mkdtemp(join(dirname(f.root), 'rejection-copy-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 262144 }
  try {
    const pin = await business(f, f.alpha, ({ db }) => makePrivateCopy(db, f.root, root, limits, signal))
    const read = (user: Actor) => business(f, user, ({ db }) => readPrivateCopy(db, root, pin, limits, signal))
    await expect(read(f.beta)).rejects.toThrow('INVALID_PRIVATE_COPY')
    const source = await read(f.alpha)
    expect(source).toStrictEqual(await inventory(f.alpha))
    return source
  } finally { await rm(root, { recursive: true }) }
}

function ordered(data: Archive) {
  expect(data.rejections).toHaveLength(2)
  return data.rejections!.toSorted((a, b) => b.committedAt.localeCompare(a.committedAt))
}

function verifyEvidence(plan: ReturnType<typeof prepareInventory>['plan'], source: Inventory, restored: Inventory) {
  const pair = buildRestoreEvidence(plan, source, restored, [])
  requireMatchingVersions(pair)
  expect(reconcileRestoreEvidence(pair)).toMatchObject({ ok: true, status: 'reconciled', discrepancies: [] })
  expect(JSON.stringify(pair)).not.toMatch(/[\u4e00-\u9fff]|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)
  // Keep each alteration valid in isolation, including the shorter text range.
  for (const field of ['rejection', 'reversal', 'locator']) {
    const changed = structuredClone(restored)
    const rows = ordered(changed)
    if (field === 'locator') rows[0]!.basis.sourceRefs[0]!.locator = { kind: 'text', start: 6, end: 7 }
    else {
      const event = field === 'reversal' ? rows[1]!.reversal! : rows[0]!
      event.reason += '被篡改'
    }
    const mismatch = buildRestoreEvidence(plan, source, changed, [])
    expect(() => requireMatchingVersions(mismatch)).toThrow('RESTORE_READBACK_MISMATCH')
    expect(reconcileRestoreEvidence(mismatch).discrepancies)
      .toContainEqual(expect.objectContaining({ code: 'OBJECT_VERSION_DIGEST_MISMATCH' }))
  }
}

async function publish(source: Inventory) {
  const { active, prior, reversal } = seed
  const original = ordered(source)
  expect(original).toStrictEqual([{ ...active, reversal: null }, {
    ...prior, reversal: { ...reversal, authorId: prior.authorId, committedAt: expect.stringMatching(/^\d{4}-.+\.\d{6}Z$/) },
  }])
  expect(original[1]!.reversal!.committedAt.slice(0, 23) + 'Z').toBe(seed.items[1]!.reversal!.recordedAt)
  const prepared = prepareInventory(source, new Map())
  const { mapped, plan } = prepared
  const sourceId = plan.remap('source', seed.sourceId), recordId = plan.remap('record', seed.recordId)
  const authorId = plan.remap('actor', active.authorId)
  expect(sourceId).not.toBe(seed.sourceId)
  expect(recordId).not.toBe(seed.recordId)
  expect(authorId).not.toBe(active.authorId)
  const { beta } = f
  expect(await inventory(beta)).not.toHaveProperty('rejections')
  await authorized(f.pool, beta.cookie.split('=')[1]!, 'web', db => publishInventory(db, f.root, prepared, signal))
  const restored = await inventory(beta)
  const rows = ordered(restored)
  expect({ ...restored, rejections: rows }).toStrictEqual({ ...mapped, rejections: ordered(mapped) })
  expect(new Set(rows.map(row => row.rejectionId)).size).toBe(2)
  const items = original.map((old, i) => {
    const { rejectionId } = rows[i]!
    expect([active.rejectionId, prior.rejectionId]).not.toContain(rejectionId)
    const basis = { sourceRefs: old.basis.sourceRefs.map(ref => ({ ...ref, sourceId })), targetRef: { recordId, version: 1 } }
    expect(rows[i]).toStrictEqual({
      ...old, rejectionId, basis, authorId, operationId: plan.privateId('operation', old.operationId),
      reversal: old.reversal && {
        ...old.reversal, authorId, operationId: plan.privateId('operation', old.reversal.operationId),
      },
    })
    return { ...seed.items[i]!, rejectionId, basis, origin: null }
  })
  expect(await history(beta)).toStrictEqual(items)
  verifyEvidence(plan, source, restored)
  return { items, rows, sourceId, recordId, restored }
}

test('K7 restores pinned 029 history without origins, hides trashed pins and permits a new local reversal', phase(async () => {
  const { alpha, beta } = f
  const source = await backup()
  const { items, rows, sourceId, recordId, restored } = await publish(source)
  const active = items[0]!, prior = items[1]!
  const change = { confirmed: true, reason: '合成撤销乙段' }
  const tail = await send(beta, historyPath, { before: active.rejectionId }, 200, null)
  expect(tail.json()).toStrictEqual({ items: [prior], next: null })
  await send(alpha, undo(active.rejectionId), change, 404)
  await send(beta, undo(seed.active.rejectionId), change, 404)
  await send(beta, undo(prior.rejectionId), change, 409)
  for (const target of [{ kind: 'record', id: recordId, version: 2 }, { kind: 'source', id: sourceId, version: 2 }]) {
    const preview = (await send(beta, '/trash/preview', target, 200, null)).json<TrashPreview>()
    expect(preview.target).toStrictEqual(target)
    const { trashId } = (await send(beta, '/trash', { preview, confirm: true }, 201)).json<TrashEntry>()
    expect(await history(beta)).toEqual([])
    await send(beta, historyPath, { before: active.rejectionId }, 404, null)
    await send(beta, undo(active.rejectionId), change, 404)
    expect(ordered(await inventory(beta))).toStrictEqual(rows)
    await send(beta, '/trash/' + trashId + '/restore', { confirm: true }, 200)
    expect(await history(beta)).toStrictEqual(items)
  }

  const key = randomUUID()
  const reverse = async () => (await send(beta, undo(active.rejectionId), change, 200, key)).json<RejectionReceipt>()
  const receipt = await reverse()
  expect(receipt).toStrictEqual({ ...active, reversal: { reason: change.reason, recordedAt: expect.any(String) } })
  expect(await reverse()).toStrictEqual(receipt)
  expect(await history(beta)).toStrictEqual([receipt, prior])
  const next = await inventory(beta)
  expect(next.records).toStrictEqual(restored.records)
  expect(next.sources).toStrictEqual(restored.sources)
  const localAuthor = await business(f, beta, async ({ actor }) => actor.id)
  expect(localAuthor).not.toBe(rows[0]!.authorId)
  expect(ordered(next)).toStrictEqual([{ ...rows[0]!, reversal: {
    authorId: localAuthor, operationId: key, reason: change.reason, committedAt: expect.stringMatching(/^\d{4}-.+\.\d{6}Z$/),
  } }, rows[1]])
  // This account appears only on the new undo, yet must survive the next backup.
  const again = prepareInventory(next, new Map())
  expect(ordered(again.mapped)[0]!.reversal).toMatchObject({
    authorId: again.plan.remap('actor', localAuthor), operationId: again.plan.privateId('operation', key),
  })
  expect(await history(alpha)).toStrictEqual(seed.items)
  expect(await inventory(alpha)).toStrictEqual(source)
}))
