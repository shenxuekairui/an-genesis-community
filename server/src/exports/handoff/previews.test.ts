import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { handoffPreviews } from './previews.ts'
import type { HandoffBuildRequest, HandoffPreviewRequest, HandoffSeal, previewHandoffSelection } from './selection.ts'

type Result = Awaited<ReturnType<typeof previewHandoffSelection>>

function example(include = true) {
  const actor = { id: randomUUID(), spaceId: randomUUID(), sessionId: randomUUID() }
  const selection = {
    workflowId: randomUUID(), version: 4, steps: [1, 3], methodVersion: 2,
    excludeEvents: [{ record: 'R-02', order: 1 }], excludeSources: [{ code: 'S-03', version: 1 }],
  }
  const slots = [1, 2].map(slot => ({ selectionCode: 'S-02', version: 2, slot }))
  const request: HandoffPreviewRequest = { selection, ...(include && { selected: slots }) }
  const snapshotId = randomUUID()
  const seal: HandoffSeal = {
    snapshotId, generatedAt: '2026-12-28T12:00:00.000Z', attachmentToken: 'a'.repeat(64),
  }
  const result: Result = {
    snapshotId, generatedAt: seal.generatedAt, seal: () => seal,
    preview: {
      token: 'b'.repeat(64), workflow: { code: 'WF-01', version: 4, asOf: '2026-12-28T11:00:00.000000Z' },
      stepOrders: [1, 3],
      items: [1, 2, 3].map<Result['preview']['items'][number]>(slot => ({
        code: 'S-01', selectionCode: 'S-02', version: 2, slot, name: '合成' + slot, bytes: 1,
        status: slot === 3 ? 'missing' : include ? 'included' : 'unselected',
      })),
      totals: {
        included: include ? 2 : 0, includedBytes: include ? 2 : 0,
        unselected: include ? 0 : 2, unselectedBytes: include ? 0 : 2, external: 0, missing: 1, missingBytes: 1,
      },
    },
    counts: { records: 1, steps: 2, distinctRuns: 0, events: 0, sources: 1, measurements: 0,
      analysisVersions: 0, discussions: 0 },
    external: 0, missing: 1, privateWarnings: ['存在缺失原件。'], methodVersion: 2, bytes: 1024, byteScope: 'content',
  }
  const build: HandoffBuildRequest = {
    selection: JSON.parse(JSON.stringify(selection)), selected: (request.selected ?? []).map(ref => ({ ...ref })),
    preview: result.preview.token, confirmed: true, allowMissing: false,
  }
  return { actor, request, result, build, seal }
}

test('keeps a private copy and returns a fresh seal for each attempt until the route releases it', () => {
  const { actor, request, result, build, seal } = example()
  const previews = handoffPreviews()
  const expected = { ...seal }
  const key = previews.issue(actor, request, result)
  expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(key).not.toBe(result.snapshotId)
  request.selection.excludeEvents![0]!.order++
  request.selected![0]!.slot = 3
  result.preview.token = 'c'.repeat(64)
  seal.attachmentToken = 'd'.repeat(64)
  result.seal = () => { throw new Error('must not retain the preview callback') }
  const first = previews.recall(actor, key, build)
  expect(first).toStrictEqual(expected)
  first.snapshotId = randomUUID()
  expect(previews.recall(actor, key, { ...build, allowMissing: true })).toStrictEqual(expected)
  previews.release(key)
  previews.release(key)
  expect(() => previews.recall(actor, key, build)).toThrow('STALE_PREVIEW')
})

test('only the issuing account, space and login can use this operation inside this server', () => {
  const { actor, request, result, build, seal } = example()
  const previews = handoffPreviews()
  const owner = { id: actor.id, spaceId: actor.spaceId }
  expect(() => previews.issue(owner, request, result)).toThrow('STALE_PREVIEW')
  expect(() => previews.issue(actor, request, JSON.parse(JSON.stringify(result)))).toThrow('STALE_PREVIEW')
  expect(() => previews.issue(actor, request, { ...result, snapshotId: randomUUID() })).toThrow('STALE_PREVIEW')
  const key = previews.issue(actor, request, result)
  expect(() => handoffPreviews().recall(actor, key, build)).toThrow('STALE_PREVIEW')
  expect(() => previews.recall(actor, randomUUID(), build)).toThrow('STALE_PREVIEW')
  expect(() => previews.recall(owner, key, build)).toThrow('STALE_PREVIEW')
  for (const field of ['id', 'spaceId', 'sessionId']) {
    expect(() => previews.recall({ ...actor, [field]: randomUUID() }, key, build)).toThrow('STALE_PREVIEW')
  }
  expect(previews.recall(actor, key, build)).toEqual(seal)
  previews.release(key)
})

test('preserves discussion privacy, exact scope, original slots and the public token, rejecting extra grants', () => {
  const { actor, request, result, build, seal } = example()
  const previews = handoffPreviews()
  const key = previews.issue(actor, request, result)
  const { selection, selected } = build
  for (const change of [
    { workflowId: randomUUID() }, { version: 5 }, { methodVersion: 3 }, { steps: [3, 1] },
    { excludeRefs: [] }, { excludeEvents: [] }, { excludeSources: [{ code: 'S-03', version: 2 }] },
  ]) {
    expect(() => previews.recall(actor, key, { ...build, selection: { ...selection, ...change } })).toThrow('STALE_PREVIEW')
  }
  for (const change of [
    { preview: seal.attachmentToken }, { preview: 'f'.repeat(64) }, { selected: [] },
    { selected: selected.slice().reverse() }, { selected: [{ ...selected[0]!, version: 1 }, selected[1]] },
    { selected: [{ ...selected[0]!, selectionCode: 'S-01' }, selected[1]] },
    { selected: [selected[0], { ...selected[1]!, slot: 3 }] }, { confirmed: false }, { allowMissing: 'true' },
    { ...seal }, { seal },
  ]) {
    const attempt = { ...build, ...change } as HandoffBuildRequest
    expect(() => previews.recall(actor, key, attempt)).toThrow('STALE_PREVIEW')
  }
  expect(previews.recall(actor, key, build)).toEqual(seal)
  previews.release(key)
})

test('no original selection means an explicit empty list on build, never an implicit grant', () => {
  const { actor, request, result, build, seal } = example(false)
  const previews = handoffPreviews()
  const key = previews.issue(actor, request, result)
  const selected = [{ selectionCode: 'S-02', version: 2, slot: 1 }]
  expect(() => previews.recall(actor, key, { ...build, selected })).toThrow('STALE_PREVIEW')
  expect(previews.recall(actor, key, build)).toEqual(seal)
  previews.release(key)
})

test('the 15 minute deadline never slides and four previews are shared across logins of one account', () => {
  let time = 0
  const previews = handoffPreviews(() => time)
  const { actor, request, result, build, seal } = example()
  const other = example()
  const foreign = previews.issue(other.actor, other.request, other.result)
  const sessions = Array.from({ length: 5 }, () => ({ ...actor, sessionId: randomUUID() }))
  const keys = sessions.map(login => previews.issue(login, request, result))
  expect(new Set(keys).size).toBe(5)
  expect(() => previews.recall(sessions[0]!, keys[0]!, build)).toThrow('STALE_PREVIEW')
  expect(previews.recall(other.actor, foreign, other.build)).toEqual(other.seal)
  time = 15 * 60 * 1000 - 1
  expect(previews.recall(sessions[1]!, keys[1]!, build)).toEqual(seal)
  time++
  expect(() => previews.recall(sessions[1]!, keys[1]!, build)).toThrow('STALE_PREVIEW')
  const fresh = previews.issue(actor, request, result)
  expect(() => previews.recall(other.actor, foreign, other.build)).toThrow('STALE_PREVIEW')
  expect(previews.recall(actor, fresh, build)).toEqual(seal)
  previews.release(fresh)
})

test('a 65th account evicts the oldest of 64 operations, without consuming later previews', () => {
  const previews = handoffPreviews()
  const { request, result, build, seal } = example()
  const actors = Array.from({ length: 65 }, () => ({
    id: randomUUID(), spaceId: randomUUID(), sessionId: randomUUID(),
  }))
  const keys = actors.map(actor => previews.issue(actor, request, result))
  expect(() => previews.recall(actors[0]!, keys[0]!, build)).toThrow('STALE_PREVIEW')
  for (const [index, key] of keys.entries()) {
    if (index) expect(previews.recall(actors[index]!, key, build)).toEqual(seal)
    previews.release(key)
  }
})
