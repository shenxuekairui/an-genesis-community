import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { EditPreferences, Preferences } from '../../../contracts/identity.ts'
import type { PreviewRequest, SelectedSource } from '../../../contracts/model-preview.ts'
import { createDeployments, type Deployment } from './deployments.ts'
import { authorizePreview, authorizeProse, canUseModels, editSelection } from './policy.ts'
import { previewStore } from './previews.ts'

function local(modelId: string, text: boolean, vision: boolean): Deployment {
  return { model: { modelId, text, vision, service: '本地', name: '合成模型' }, revision: 'v1',
    adapter: async () => { throw new Error('preview must not invoke an adapter') } }
}
const text = local('text', true, false)
const image = local('image', false, true)
const both = local('both', true, true)
const registry = createDeployments([text, image, both])
const actor = () => ({ userId: randomUUID(), spaceId: randomUUID(), sessionId: randomUUID() })
const pref: Preferences = { version: 7, home: 'library', pins: [],
  aiEnabled: true, textModelId: 'text', visionModelId: 'image' }
const fragment: SelectedSource = { sourceId: randomUUID(), version: 1, locator: { kind: 'text', start: 0, end: 2 } }
const page: SelectedSource = { sourceId: randomUUID(), version: 2, locator: { kind: 'page', page: 1 } }
const region: SelectedSource = { ...page, locator: { kind: 'region', page: 1, x: 0, y: 0, w: 0.2, h: 1 } }

function request(modelId: string, sourceRefs: SelectedSource[], context = ''): PreviewRequest {
  return { modelId, sourceRefs, context, targetVersions: [] }
}

test('prose requires the enabled account text choice and dedicated deployment on every check', () => {
  const principal = actor()
  let calls = 0
  const proseAdapter = async () => { calls++; return 'unused' }
  const configured = createDeployments([{ ...text, proseAdapter }, image, { ...both, proseAdapter }])
  const authorize = (id: string, preferences = pref) => authorizeProse(configured, principal, preferences, id)
  expect(authorizeProse(createDeployments(), principal, pref, 'text')).toBeNull()
  expect(authorizeProse(registry, principal, pref, 'text')).toBeNull()
  expect(authorize('text', { ...pref, aiEnabled: false })).toBeNull()
  expect(authorize('text', { ...pref, textModelId: null })).toBeNull()
  expect(authorize('both', { ...pref, visionModelId: 'both' })).toBeNull()
  expect(authorize('image', { ...pref, textModelId: 'image' })).toBeNull()
  for (const id of ['both', 'image', 'text ', 'TEXT', '', 'missing']) expect(authorize(id)).toBeNull()
  const first = authorize('text')
  expect(first).toStrictEqual({
    ...principal, enabled: true, preferencesVersion: 7, model: text.model, deploymentRevision: 'v1',
  })
  const next = { ...pref, version: 9, textModelId: 'both', visionModelId: 'both' }
  expect(authorize('text', next)).toBeNull()
  expect(authorize('both', next)).toStrictEqual({
    ...principal, enabled: true, preferencesVersion: 9, model: { ...both.model, vision: false }, deploymentRevision: 'v1',
  })
  expect(authorizePreview(configured, principal, next, request('both', [region]))?.model).toStrictEqual(both.model)
  expect(authorizePreview(configured, principal, next, request('both', []))).toBeNull()
  expect(calls).toBe(0)
})

test('prose consent authority pins current identity, preference generation and deployment revision', () => {
  const principal = actor()
  const configured = (revision: string) => createDeployments([{ ...text, revision, proseAdapter: async () => '' }])
  const first = configured('v1')
  const authority = authorizeProse(first, principal, pref, 'text')!
  expect(authority).not.toBeNull()
  for (const change of [{ userId: randomUUID() }, { sessionId: randomUUID() }, { spaceId: randomUUID() }]) {
    expect(authorizeProse(first, { ...principal, ...change }, pref, 'text')).toStrictEqual({ ...authority, ...change })
  }
  expect(authorizeProse(first, principal, { ...pref, version: 9 }, 'text'))
    .toStrictEqual({ ...authority, preferencesVersion: 9 })
  expect(authorizeProse(configured('v2'), principal, pref, 'text')).toStrictEqual({ ...authority, deploymentRevision: 'v2' })
})

test('personal model choices are capability-specific and never enable themselves', () => {
  const disabled = { aiEnabled: false, textModelId: null, visionModelId: null }
  const edit = (patch: Omit<EditPreferences, 'baseVersion'>) => editSelection(registry, disabled, { baseVersion: 7, ...patch })
  expect(edit({ aiEnabled: true })).toBeNull()
  expect(edit({ textModelId: 'image' })).toBeNull()
  expect(edit({ visionModelId: 'text' })).toBeNull()
  expect(edit({ textModelId: 'not-deployed' })).toBeNull()
  expect(edit({ textModelId: 'both' })).toEqual({ ...disabled, textModelId: 'both' })
  expect(canUseModels(registry, { ...disabled, textModelId: 'both' })).toBe(false)
  for (const choice of [{ textModelId: 'text' }, { visionModelId: 'image' },
    { textModelId: 'both', visionModelId: 'both' }]) {
    const saved = edit({ ...choice, aiEnabled: true })
    expect(saved).toEqual({ ...disabled, ...choice, aiEnabled: true })
    expect(canUseModels(registry, saved!)).toBe(true)
    expect(editSelection(registry, saved!, { baseVersion: 8, textModelId: null, visionModelId: null })).toBeNull()
  }
})

test('offline deployments allow manual preference edits, disabling and clearing stale selections', () => {
  const none = createDeployments()
  const selections = { aiEnabled: true, textModelId: 'text', visionModelId: 'image' }
  expect(canUseModels(none, pref)).toBe(false)
  expect(editSelection(none, pref, { baseVersion: 7, home: 'find' })).toEqual(selections)
  expect(editSelection(none, pref, { baseVersion: 7, aiEnabled: false })).toEqual({ ...selections, aiEnabled: false })
  expect(editSelection(none, pref, { baseVersion: 7, ...selections, aiEnabled: false }))
    .toEqual({ ...selections, aiEnabled: false })
  expect(editSelection(none, pref, { baseVersion: 7, aiEnabled: false, textModelId: 'unknown' })).toBeNull()
  expect(editSelection(none, pref, { baseVersion: 7, aiEnabled: false, textModelId: null, visionModelId: null }))
    .toEqual({ aiEnabled: false, textModelId: null, visionModelId: null })
  expect(editSelection(none, pref, { baseVersion: 7, aiEnabled: false, textModelId: 'not-deployed' })).toBeNull()
  expect(editSelection(none, pref, { baseVersion: 7, aiEnabled: true })).toBeNull()
  const remaining = createDeployments([image])
  expect(canUseModels(remaining, pref)).toBe(true)
  expect(authorizePreview(remaining, actor(), pref, request('image', [region]))).not.toBeNull()
  expect(authorizePreview(remaining, actor(), pref, request('text', [fragment]))).toBeNull()
})

test('text and image selections stay separate even when another compatible model is deployed', () => {
  const principal = actor()
  const authorize = (req: PreviewRequest, saved = pref) => authorizePreview(registry, principal, saved, req)
  expect(authorize(request('text', [fragment], '合成上下文'))).toEqual({
    ...principal, preferencesVersion: 7, enabled: true, model: text.model, deploymentRevision: 'v1',
  })
  expect(authorize(request('both', [fragment]))).toBeNull()
  expect(authorize(request('image', [fragment]))).toBeNull()
  expect(authorize(request('text', [fragment]), { ...pref, aiEnabled: false })).toBeNull()
  expect(authorize(request('text', [fragment, fragment]))).toBeNull()
  expect(authorize(request('text', []))).toBeNull()
  for (const picture of [page, region]) {
    expect(authorize(request('image', [picture]))?.model).toEqual(image.model)
    expect(authorize(request('both', [picture]))).toBeNull()
    expect(authorize(request('text', [picture]))).toBeNull()
    expect(authorize(request('image', [picture], '合成上下文'))).toBeNull()
    const visual = { ...pref, visionModelId: 'both' }
    expect(authorize(request('both', [picture], '合成上下文'), visual)?.model).toEqual(both.model)
    for (const refs of [[fragment, picture], [picture, fragment]]) {
      expect(authorize(request('both', refs), visual)).toBeNull()
      expect(authorize(request('both', refs), { ...pref, textModelId: 'both' })).toBeNull()
      const mixed = { ...visual, textModelId: 'both' }
      expect(authorize(request('both', refs), mixed)?.model).toEqual(both.model)
      for (const id of ['text', 'image']) {
        expect(authorize(request(id, refs), { ...pref, textModelId: id, visionModelId: id })).toBeNull()
      }
    }
  }
})

const read = async () => ({ kind: 'text' as const, text: '合成PRIVATE' })
const signal = new AbortController().signal

test('a ticket cannot cross an account, space, session or disable and re-enable cycle, even with the same choice', async () => {
  const principal = actor()
  const scope = request('text', [fragment])
  const store = previewStore()
  const initial = authorizePreview(registry, principal, pref, scope)!
  const { previewId, scopeDigest } = await store.prepare(initial, scope, read, signal)
  const proof = { previewId, scopeDigest }
  let checks = 0
  const recheck = async () => { checks++; return true }
  for (const changed of [{ userId: randomUUID() }, { spaceId: randomUUID() }, { sessionId: randomUUID() }]) {
    const other = authorizePreview(registry, { ...principal, ...changed }, pref, scope)!
    await expect(store.take(other, proof, recheck, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  }
  const off = { ...pref, version: 8, aiEnabled: false }
  expect(authorizePreview(registry, principal, off, scope)).toBeNull()
  expect(authorizePreview(createDeployments(), principal, pref, scope)).toBeNull()
  const restored = authorizePreview(registry, principal, { ...pref, version: 9 }, scope)!
  await expect(store.take(restored, proof, recheck, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  expect(checks).toBe(0)
  const fresh = await store.prepare(restored, scope, read, signal)
  const confirm = { previewId: fresh.previewId, scopeDigest: fresh.scopeDigest }
  expect((await store.take(restored, confirm, recheck, signal)).renderedInputs.items)
    .toEqual([{ kind: 'text', text: '合成' }])
  await expect(store.take(restored, confirm, recheck, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  expect(checks).toBe(1)
})

test('host revocation during source recheck blocks late approval and replay without touching another space', async () => {
  const store = previewStore()
  const scope = request('text', [fragment])
  const first = authorizePreview(registry, actor(), pref, scope)!
  const second = authorizePreview(registry, actor(), pref, scope)!
  const { previewId, scopeDigest } = await store.prepare(first, scope, read, signal)
  const other = await store.prepare(second, scope, read, signal)
  const proof = { previewId, scopeDigest }
  await expect(store.take(first, proof, async () => {
    store.invalidate(first.spaceId)
    return true
  }, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  await expect(store.take(first, proof, async () => true, signal)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  const next = { previewId: other.previewId, scopeDigest: other.scopeDigest }
  expect((await store.take(second, next, async () => true, signal)).request).toEqual(scope)
})
