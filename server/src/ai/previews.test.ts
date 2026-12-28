import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { Confirmation, RenderedInputs } from '../../../contracts/model-preview.ts'
import type { ReportProseRequest } from '../../../contracts/report-prose.ts'
import { previewStore, type PreviewAuthority } from './previews.ts'

function fixture() {
  let time = 10000
  const { request, result } = modelExample()
  const authority: PreviewAuthority = {
    userId: randomUUID(), sessionId: randomUUID(), spaceId: randomUUID(), deploymentRevision: 'v1',
    enabled: true, preferencesVersion: 3, model: { modelId: request.modelId, service: '合成',
      name: '文字', text: true, vision: false },
  }
  const store = previewStore(() => time)
  const signal = new AbortController().signal
  const read = async () => ({ kind: 'text' as const, text: result.transcript + ' PRIVATE_TAIL' })
  const prepare = () => store.prepare(authority, request, read, signal)
  return { request, authority, store, prepare, read, signal, expire() { time += 300000 } }
}

const ok = async () => true
const refused = /^PREVIEW_UNAVAILABLE$/

test('confirmation consumes only the exact rendered bytes once, after checking the original versions', async () => {
  const { authority, request, prepare, store, signal } = fixture()
  const original = structuredClone(request)
  const preview = await prepare()
  const { previewId, scopeDigest } = preview
  const proof = { previewId, scopeDigest }
  const approved = structuredClone(preview.renderedInputs)
  expect(JSON.stringify(preview)).not.toMatch(/PRIVATE|sessionId|deploymentRevision|sourceId/)
  request.context = 'PRIVATE_CONTEXT'
  preview.renderedInputs.items.splice(0)
  let checks = 0
  for (const changed of [{ userId: randomUUID() }, { sessionId: randomUUID() }, { spaceId: randomUUID() },
    { enabled: false }, { preferencesVersion: 4 }, { deploymentRevision: 'v2' },
    { model: { ...authority.model, service: '其他' } }]) {
    await expect(store.take({ ...authority, ...changed }, proof, async () => { checks++; return true }, signal))
      .rejects.toThrow(refused)
  }
  expect(checks).toBe(0)
  await expect(store.take(authority, { ...proof, scopeDigest: 'a'.repeat(64) }, ok, signal)).rejects.toThrow(refused)
  const sent = await store.take(authority, proof, async scope => {
    checks++
    expect(scope).toEqual(original)
    scope.context = 'PRIVATE_CHECK'
    return true
  }, signal)
  expect(sent).toEqual({ request: original, renderedInputs: approved })
  expect(checks).toBe(1)
  await expect(store.take(authority, proof, ok, signal)).rejects.toThrow(refused)
})

test('overlapping confirms yield at most one grant, replacements cannot be consumed by late work', async () => {
  const { authority, request, prepare, store, read, signal } = fixture()
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  const slow = store.prepare(authority, request, async () => { await gate; return read() }, signal)
  const { previewId, scopeDigest } = await prepare()
  open()
  await expect(slow).rejects.toThrow(refused)
  const proof = { previewId, scopeDigest }
  const outcomes = await Promise.allSettled([store.take(authority, proof, ok, signal), store.take(authority, proof, ok, signal)])
  expect(outcomes.filter(s => s.status === 'fulfilled')).toHaveLength(1)
  const pending = await prepare()
  const late = store.take(authority, { previewId: pending.previewId, scopeDigest: pending.scopeDigest }, ok, signal)
  const fresh = prepare()
  await expect(late).rejects.toThrow(refused)
  const next = await fresh
  expect(next.scopeDigest).not.toBe(pending.scopeDigest)
  expect((await store.take(authority, { previewId: next.previewId, scopeDigest: next.scopeDigest }, ok, signal)).request)
    .toEqual(request)
})

test('disabled, cancelled, expired, superseded and failed checks never release a payload', async () => {
  for (const reason of ['expired', 'late', 'disabled', 'revoked', 'cancel', 'throw', 'version']) {
    const { store, authority, request, prepare, signal, expire } = fixture()
    const { previewId, scopeDigest } = await prepare()
    const proof = { previewId, scopeDigest }
    if (reason === 'expired') expire()
    if (reason === 'disabled') {
      await expect(store.prepare({ ...authority, enabled: false }, request, async () => {
        throw new Error('PRIVATE_PATH')
      }, signal)).rejects.toThrow(refused)
    }
    const controller = new AbortController()
    await expect(store.take(authority, proof, async () => {
      if (reason === 'late') expire()
      if (reason === 'revoked') store.invalidate(authority.spaceId)
      if (reason === 'cancel') controller.abort()
      if (reason === 'throw') throw new Error('PRIVATE_REASON')
      return reason !== 'version'
    }, controller.signal)).rejects.toThrow(refused)
    await expect(store.take(authority, proof, ok, signal)).rejects.toThrow(refused)
  }
})

function proseFixture() {
  const base = fixture()
  const scope: ReportProseRequest = {
    modelId: base.authority.model.modelId,
    selection: { reportId: randomUUID(), version: 2, ranges: [{ start: 5, end: 8 }, { start: 10, end: 12 }] },
  }
  const payload: RenderedInputs = { context: '', items: [
    { kind: 'text', text: '甲🧪。' }, { kind: 'text', text: '乙。' },
  ] }
  const prose = () => base.store.prepareProse(base.authority, scope, async () => payload, base.signal)
  return { ...base, scope, payload, prose }
}

const proofOf = ({ previewId, scopeDigest }: Confirmation) => ({ previewId, scopeDigest })

test('report scope and visible bytes survive caller mutation and only the exact authority can confirm once', async () => {
  const { store, authority, signal, scope, payload } = proseFixture()
  const request = structuredClone(scope)
  const renderedInputs = structuredClone(payload)
  const preview = await store.prepareProse(authority, scope, async copy => {
    expect(copy).toStrictEqual(request)
    copy.selection.ranges.splice(0)
    return payload
  }, signal)
  const proof = proofOf(preview)
  expect(preview.renderedInputs).toStrictEqual(renderedInputs)
  expect(JSON.stringify(preview)).not.toMatch(/reportId|selection|deploymentRevision|sessionId/)
  scope.selection.version++
  preview.renderedInputs.context = 'PRIVATE'
  payload.items.splice(0)
  store.pendingProse(authority.sessionId, proof)!.selection.ranges.splice(0)
  let checks = 0
  for (const change of [{ spaceId: randomUUID() }, { sessionId: randomUUID() }, { userId: randomUUID() },
    { enabled: false }, { deploymentRevision: 'v2' }, { preferencesVersion: 4 },
    { model: { ...authority.model, modelId: 'other' } }]) {
    await expect(store.takeProse({ ...authority, ...change }, proof, async () => { checks++; return true }, signal))
      .rejects.toThrow(refused)
  }
  expect(checks).toBe(0)
  expect(store.pendingProse(authority.sessionId, proof)).toStrictEqual(request)
  const approved = await store.takeProse(authority, proof, async (copy, rendered) => {
    expect(copy).toStrictEqual(request)
    expect(rendered).toStrictEqual(renderedInputs)
    copy.selection.version++
    rendered.items.splice(0)
    return true
  }, signal)
  expect(approved).toStrictEqual({ request, renderedInputs })
  expect(store.pendingProse(authority.sessionId, proof)).toBeNull()
  await expect(store.takeProse(authority, proof, ok, signal)).rejects.toThrow(refused)
})

test('materials and report prose supersede each other but neither can redeem the other purpose', async () => {
  const { store, authority, signal, prose, prepare, scope, request } = proseFixture()
  const first = proofOf(await prepare())
  const second = proofOf(await prose())
  const { sessionId } = authority
  expect(store.pending(sessionId, first)).toBeNull()
  expect(store.pending(sessionId, second)).toBeNull()
  expect(store.pendingProse(sessionId, second)).toEqual(scope)
  await expect(store.take(authority, second, ok, signal)).rejects.toThrow(refused)
  const third = proofOf(await prepare())
  expect(store.pendingProse(sessionId, second)).toBeNull()
  expect(store.pendingProse(sessionId, third)).toBeNull()
  await expect(store.takeProse(authority, third, ok, signal)).rejects.toThrow(refused)
  expect((await store.take(authority, third, ok, signal)).request).toEqual(request)
  const last = proofOf(await prose())
  await expect(store.takeProse(authority, { ...last, scopeDigest: second.scopeDigest }, ok, signal))
    .rejects.toThrow(refused)
  const attempts = await Promise.allSettled([store.takeProse(authority, last, ok, signal),
    store.takeProse(authority, last, ok, signal)])
  expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1)
})

test('report preview rejects a mismatched text model, invalid ranges and non-passage content', async () => {
  const { store, authority, scope, signal, payload } = proseFixture()
  let reads = 0
  const render = async () => { reads++; return payload }
  const vision = { ...authority, model: { ...authority.model, text: false, vision: true } }
  await expect(store.prepareProse(vision, scope, render, signal)).rejects.toThrow(refused)
  await expect(store.prepareProse(authority, { ...scope, modelId: 'other' }, render, signal)).rejects.toThrow(refused)
  const overlap = { ...scope.selection, ranges: [{ start: 1, end: 4 }, { start: 3, end: 5 }] }
  await expect(store.prepareProse(authority, { ...scope, selection: overlap }, render, signal)).rejects.toThrow(refused)
  expect(reads).toBe(0)
  const bad: RenderedInputs[] = [
    { ...payload, context: 'PRIVATE' }, { ...payload, items: payload.items.slice(1) },
    { ...payload, items: [payload.items[0]!, { kind: 'image', pngBase64: 'a'.repeat(12) }] },
    { ...payload, items: [payload.items[0]!, { kind: 'text', text: '额外文字。' }] },
  ]
  for (const result of bad) {
    await expect(store.prepareProse(authority, scope, async () => result, signal)).rejects.toThrow(refused)
  }
})

test('a newer material preview preempts both an unfinished prose render and a late confirmation', async () => {
  const { store, authority, signal, scope, payload, prepare, prose, request } = proseFixture()
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  const slow = store.prepareProse(authority, scope, async () => { await gate; return payload }, signal)
  const first = proofOf(await prepare())
  open()
  await expect(slow).rejects.toThrow(refused)
  expect(store.pending(authority.sessionId, first)).toEqual(request)
  const late = store.takeProse(authority, proofOf(await prose()), ok, signal)
  const newer = prepare()
  await expect(late).rejects.toThrow(refused)
  expect(store.pending(authority.sessionId, proofOf(await newer))).toEqual(request)
})

test('prose and material previews share the session cap and release slots on expiry', async () => {
  const { store, authority, prepare, expire, scope, payload, signal } = proseFixture()
  const first = proofOf(await prepare())
  const another = () => store.prepareProse({ ...authority, sessionId: randomUUID() }, scope, async () => payload, signal)
  for (let i = 1; i < 128; i++) await another()
  await expect(another()).rejects.toThrow(refused)
  expire()
  expect(store.pending(authority.sessionId, first)).toBeNull()
  await expect(another()).resolves.toMatchObject({ renderedInputs: payload })
})

test('expired, revoked, aborted or stale report checks release no bytes or reusable ticket', async () => {
  for (const reason of ['expired', 'late', 'settings', 'revoke', 'cancel', 'stale']) {
    const { store, authority, prose, signal, expire } = proseFixture()
    const proof = proofOf(await prose())
    if (reason === 'expired') expire()
    const controller = new AbortController()
    await expect(store.takeProse(authority, proof, async () => {
      if (reason === 'late') expire()
      if (reason === 'settings') store.invalidate(authority.spaceId, authority.preferencesVersion + 1)
      if (reason === 'revoke') store.discard(authority.sessionId)
      if (reason === 'cancel') controller.abort()
      return reason !== 'stale'
    }, controller.signal)).rejects.toThrow(refused)
    await expect(store.takeProse(authority, proof, ok, signal)).rejects.toThrow(refused)
  }
})
