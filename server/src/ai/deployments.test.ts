import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { modelExample } from '../../../contracts/model-fixture.ts'
import { isModelList } from '../../../contracts/model-preview.ts'
import { attemptModel } from './attempt.ts'
import { createDeployments, type Deployment } from './deployments.ts'
import { previewStore } from './previews.ts'

function local(modelId = 'local-1'): Deployment {
  return {
    model: { modelId, service: '合成本地服务', name: '文字', text: true, vision: false },
    revision: 'private-v1',
    adapter: async input => input.context,
  }
}

test('default has no service and resolution is exact with no implicit model fallback', () => {
  expect(createDeployments().list()).toStrictEqual({ items: [] })
  expect(createDeployments().listProse()).toStrictEqual({ items: [] })
  expect(createDeployments().resolve('local-1')).toBeUndefined()
  const model = local()
  const registry = createDeployments([model])
  for (const id of ['LOCAL-1', 'local-1 ', 'local-1\n', '', 'constructor', '__proto__', 'toString']) {
    expect(registry.resolve(id)).toBeUndefined()
  }
  expect(registry.resolve(model.model.modelId)?.adapter).toBe(model.adapter)
  expect(registry.listProse()).toStrictEqual({ items: [] })
  expect(registry.resolve(model.model.modelId)?.proseAdapter).toBeUndefined()
})

test('prose requires a separate private binding, and exposes only text capability', async () => {
  const both = local('both')
  both.model.vision = true
  let regular = 0, prose = 0
  both.adapter = async () => { regular++; return 'generic' }
  both.proseAdapter = Object.assign(async () => { prose++; return 'dedicated' }, {
    toJSON: () => { throw new Error('private-hook') },
  })
  const other = local('other')
  const registry = createDeployments([other, both])
  const model = { ...both.model }
  const textOnly = { ...model, vision: false }
  const listed = registry.listProse()
  expect(isModelList(listed)).toBe(true)
  expect(listed).toStrictEqual({ items: [textOnly] })
  listed.items[0]!.name = 'changed'
  both.model.text = false
  both.proseAdapter = async () => 'replacement'
  both.revision = 'changed'
  expect(registry.list()).toStrictEqual({ items: [other.model, model] })
  expect(registry.listProse()).toStrictEqual({ items: [textOnly] })
  const bound = registry.resolve('both')!
  expect(bound.revision).toBe('private-v1')
  expect(Object.keys(bound)).toEqual(['model'])
  expect(Reflect.set(bound, 'proseAdapter', both.proseAdapter)).toBe(false)
  expect(JSON.parse(JSON.stringify(bound))).toStrictEqual({ model })
  expect(bound.adapter).toBe(both.adapter)
  expect([regular, prose]).toEqual([0, 0])
  const signal = new AbortController().signal
  const rendered = { context: '', items: [
    { kind: 'text' as const, text: '合成甲。' }, { kind: 'text' as const, text: '合成乙。' },
  ] }
  expect(await bound.proseAdapter!(rendered, signal)).toBe('dedicated')
  const image = { kind: 'image' as const, pngBase64: 'iVBORw0KGgo=' }
  await expect(bound.proseAdapter!({ context: '', items: [...rendered.items, image] }, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(bound.proseAdapter!({ ...rendered, context: '未选文字' }, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(bound.proseAdapter!(rendered, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect([regular, prose]).toEqual([0, 1])
})

test('a failed prose call does not switch to the general adapter', async () => {
  const item = local()
  let regular = 0
  item.adapter = async () => { regular++; return 'generic' }
  item.proseAdapter = async () => { throw new Error('MODEL_UNAVAILABLE') }
  const binding = createDeployments([item]).resolve(item.model.modelId)!
  await expect(binding.proseAdapter!({ context: '', items: [
    { kind: 'text', text: '合成甲。' }, { kind: 'text', text: '合成乙。' },
  ] }, new AbortController().signal)).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(regular).toBe(0)
})

test('prose cannot share any general adapter, accept image-only deployments or bypass descriptor checks', () => {
  const item = local('text'), other = local('other')
  let reads = 0
  const getter = () => { reads++; throw new Error('private') }
  const dedicated = async () => 'private'
  const entry = { ...item, proseAdapter: dedicated }
  for (const entries of [
    [{ ...item, proseAdapter: item.adapter }],
    [other, { ...item, proseAdapter: other.adapter }],
    [{ ...item, proseAdapter: other.adapter }, other],
    [{ ...entry, model: { ...item.model, text: false, vision: true } }],
    [{ ...entry, proseAdapter: null }], [{ ...entry, proseAdapter: undefined }], [{ ...entry, token: 'private' }],
    [{ ...entry, proseAdapter: new Proxy(dedicated, { get: getter }) }],
    [Object.defineProperty({ ...item }, 'proseAdapter', { value: dedicated })],
    [Object.defineProperty({ ...item }, 'proseAdapter', { enumerable: true, get: getter })],
    [new Proxy(entry, { getOwnPropertyDescriptor: getter })],
  ]) expect(() => createDeployments(entries as Deployment[])).toThrow(/^INVALID_DEPLOYMENT$/)
  expect(reads).toBe(0)
})

test('public list and selected capabilities are pinned independently of mutable configuration and callers', async () => {
  const text = local()
  const image = local('local-2')
  image.model = { ...image.model, name: '图像', vision: true, text: false }
  let calls = 0
  image.adapter = Object.assign(async () => { calls++; return 'image' }, { toJSON: () => 'private-hook' })
  const entries = [text, image]
  const expected = structuredClone({ items: entries.map(entry => entry.model) })
  const registry = createDeployments(entries)
  image.adapter = async () => 'replacement'
  image.model.modelId = 'replacement'
  image.model.text = true
  image.revision = 'new-revision'
  entries.length = 0
  const publicList = registry.list()
  expect(isModelList(publicList)).toBe(true)
  expect(publicList).toStrictEqual(expected)
  publicList.items[0]!.vision = true
  publicList.items.pop()
  expect(registry.list()).toStrictEqual(expected)
  expect(registry.resolve('replacement')).toBeUndefined()
  const selected = registry.resolve('local-2')!
  expect(selected.revision).toBe('private-v1')
  expect(selected.model).toStrictEqual(expected.items[1])
  expect(Reflect.set(selected, 'adapter', image.adapter)).toBe(false)
  expect(Reflect.set(selected.model, 'text', true)).toBe(false)
  expect(JSON.stringify([registry, registry.list(), selected])).not.toMatch(/private|revision|adapter/)
  expect(calls).toBe(0)
  const input = { context: '', items: [{ kind: 'image' as const, pngBase64: 'iVBORw0KGgo=' }] }
  expect(await selected.adapter(input, new AbortController().signal)).toBe('image')
  expect(calls).toBe(1)
})

test('changing only the deployment revision requires fresh consent before invoking the replacement', async () => {
  const { request, result } = modelExample()
  const previous = createDeployments([local(request.modelId)]).resolve(request.modelId)!
  const authority = { userId: randomUUID(), sessionId: randomUUID(), spaceId: randomUUID(), enabled: true,
    preferencesVersion: 1, deploymentRevision: previous.revision, model: previous.model }
  const store = previewStore()
  const signal = new AbortController().signal
  const read = async () => ({ kind: 'text' as const, text: result.transcript + 'PRIVATE' })
  const old = await store.prepare(authority, request, read, signal)
  let calls = 0
  const current = createDeployments([{ ...local(request.modelId), revision: 'private-v2', adapter: async input => {
    calls++
    expect(input).toStrictEqual(old.renderedInputs)
    return JSON.stringify({ transcript: result.transcript, suggestions: [] })
  } }]).resolve(request.modelId)!
  const next = { ...authority, model: current.model, deploymentRevision: current.revision }
  const take = ({ previewId, scopeDigest }: typeof old) =>
    store.take(next, { previewId, scopeDigest }, async () => true, signal)
  await expect(take(old)).rejects.toThrow('PREVIEW_UNAVAILABLE')
  expect(calls).toBe(0)
  const approved = await take(await store.prepare(next, request, read, signal))
  expect((await attemptModel(approved, current.adapter, signal, 10000, async () => true)).status).toBe('succeeded')
  expect(calls).toBe(1)
})

test('rejects the whole invalid configuration before a partial list becomes available', () => {
  const item = local()
  const full = Array.from({ length: 64 }, (_, i) => local('local-' + i))
  expect(createDeployments(full).list().items).toHaveLength(64)
  for (const entries of [
    [...full, local('overflow')], [item, { ...local(), revision: 'other' }],
    null, {}, [null], Array(1), [{ ...item, adapter: null }], [{ ...item, token: 'private' }],
    ...['', ' ', 'a b', 'v1\n', 'v1\u200b', 'v'.repeat(129), 1].map(revision => [{ ...item, revision }]),
    ...[{ text: false }, { vision: 1 }, { token: 'private' }, { modelId: 'https://invalid.example' },
      { name: '名称\u202e' }, { name: '\ud83d', service: '\udcbe' }, { service: '  ' }]
      .map(edit => [{ ...item, model: { ...item.model, ...edit } }]),
  ]) expect(() => createDeployments(entries as Deployment[])).toThrow(/^INVALID_DEPLOYMENT$/)
})

test('hidden properties, accessors and proxies cannot change the validated binding or disclose configuration', () => {
  const item = local()
  let reads = 0
  const getter = () => { reads++; throw new Error('private') }
  for (const entries of [
    Object.defineProperty([item], '0', { get: getter }),
    [Object.defineProperty(local(), 'adapter', { get: getter })],
    [{ ...item, model: Object.defineProperty({ ...item.model }, 'service', { get: getter }) }],
    [{ ...item, model: Object.create(item.model) }],
    [{ ...item, model: Object.defineProperty({ ...item.model }, 'token', { value: 'private' }) }],
    [new Proxy(item, { ownKeys: getter })], new Proxy([item], { get: getter }),
  ]) expect(() => createDeployments(entries)).toThrow(/^INVALID_DEPLOYMENT$/)
  expect(reads).toBe(0)
})
