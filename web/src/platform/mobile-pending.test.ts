import { expect, test, vi } from 'vitest'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { openDeviceDrafts } from './device-drafts.ts'
import { finishPendingDraft, inspectPendingDraft, lastCommittedDraft, openLatestDraft } from './mobile-pending.ts'

type Bridge = NonNullable<Parameters<typeof openDeviceDrafts>[2]>
const generation = crypto.randomUUID()
const draftId = crypto.randomUUID()
const files = ['a', 'b'].map(letter => ({
  localFileId: crypto.randomUUID(), name: '原图 🧪.png', bytes: 32,
  mediaType: 'image/png', sha256: letter.repeat(64),
}))

function row(version: number, props: Partial<DraftInput> = {}) {
  const input: DraftInput = {
    draftId, expectedVersion: Math.max(0, version - 1), text: '原始\r\n  🧪', files: [], external: [], ...props,
  }
  return { version, input, missing: [] as string[], operationId: crypto.randomUUID() }
}

async function fixture(version = 1) {
  const controller = new AbortController()
  const { signal } = controller
  const current = vi.fn(() => true)
  const old = row(0, { text: '先前中断' })
  const base = row(1, { files: [structuredClone(files[0]!)] })
  const target = row(0, { expectedVersion: version, files: structuredClone(files), text: ' \t图文\nA\u0301 🧪\r\n' })
  const other = row(0, { draftId: crypto.randomUUID() })
  const state = {
    history: version ? [base] : [],
    pending: version ? [old, other, target] : [other, target],
    afterSave: () => {},
  }
  const bridge = {
    bind: vi.fn<Bridge['bind']>().mockResolvedValue({ generation }),
    pending: vi.fn<Bridge['pending']>(async () => ({ revisions: state.pending })),
    history: vi.fn<Bridge['history']>(async () => ({ revisions: state.history })),
    save: vi.fn<Bridge['save']>(async ({ input }) => {
      expect(input).toEqual(target.input)
      state.pending = state.pending.filter(item => item !== target)
      state.history.push({ ...target, version: version + 1 })
      state.afterSave()
      return { draftId, version: version + 1, operationId: target.operationId }
    }),
    ids: vi.fn<Bridge['ids']>(),
    recover: vi.fn<Bridge['recover']>(),
  }
  const store = await openDeviceDrafts(exampleSession, current, bridge)
  const inspect = () => inspectPendingDraft(store, draftId, signal)
  const finish = (preview: Awaited<ReturnType<typeof inspect>>) => finishPendingDraft(store, preview, signal)
  const open = () => openLatestDraft(store, draftId, signal)
  const view = () => lastCommittedDraft(store, draftId, signal)
  return { base, old, target, other, bridge, state, inspect, finish, open, view, current, controller }
}

test.each([0, 1])('recovers one ordered manifest above version %i with a single frozen confirmation', async version => {
  const f = await fixture(version)
  await expect(f.open()).rejects.toThrow('DRAFT_PENDING')
  const preview = await f.inspect()
  const { text } = f.target.input
  expect(preview).toEqual({ draftId, operationId: f.target.operationId, expectedVersion: version, text, files })
  expect(Object.isFrozen(preview)).toBe(true)
  expect(Object.isFrozen(preview.files)).toBe(true)
  expect(preview.files.every(Object.isFrozen)).toBe(true)
  expect(f.bridge.save).not.toHaveBeenCalled()
  const result = f.finish(preview)
  await expect(f.finish(preview)).rejects.toThrow('VERSION_CONFLICT')
  await expect(result).resolves.toEqual({ version: version + 1, text, files })
  expect(f.bridge.save).toHaveBeenCalledExactlyOnceWith({ generation, input: f.target.input })
  expect(f.state.pending).toEqual(version ? [f.old, f.other] : [f.other])
  await expect(f.open()).resolves.toEqual({ version: version + 1, text, files, olderPending: version > 0 })
})

test('orphaned saves cannot block an intact newer version or become a replay target', async () => {
  const { state, old, open, inspect, bridge } = await fixture()
  old.input.files = files
  old.missing = [files[1]!.localFileId]
  state.pending = [old]
  state.history.unshift(row(2, { text: '新版' }))
  await expect(open()).resolves.toEqual({ version: 2, text: '新版', files: [], olderPending: true })
  await expect(inspect()).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.save).not.toHaveBeenCalled()
})

test('rejects ambiguous, future, overlapping and unsupported pending operations without a write', async () => {
  const { target, base, state, bridge, inspect } = await fixture()
  state.pending.push(row(0, { expectedVersion: 1 }))
  await expect(inspect()).rejects.toThrow('DRAFT_PENDING')
  state.pending = [row(0, { expectedVersion: 2 })]
  await expect(inspect()).rejects.toThrow('DAMAGED_DRAFT')
  state.pending = [{ ...target, operationId: base.operationId }]
  await expect(inspect()).rejects.toThrow('DAMAGED_DRAFT')
  state.pending = [row(0, { expectedVersion: 1, external: [{ kind: 'external', locator: 'synthetic' }] })]
  await expect(inspect()).rejects.toThrow('UNSUPPORTED_DRAFT')
  state.pending = [target]
  target.missing = [files[1]!.localFileId]
  await expect(inspect()).rejects.toThrow('MISSING_ORIGINAL')
  target.missing = []
  target.input.files[0]!.sha256 = 'f'.repeat(64)
  await expect(inspect()).rejects.toThrow('DAMAGED_DRAFT')
  expect(bridge.save).not.toHaveBeenCalled()
})

test('a pending change while reading and a broken committed chain cannot produce a preview', async () => {
  const { target, inspect, bridge, state } = await fixture()
  bridge.pending.mockResolvedValueOnce({ revisions: [target] })
  await expect(inspect()).rejects.toThrow('VERSION_CONFLICT')
  state.history = [row(2)]
  await expect(inspect()).rejects.toThrow('DAMAGED_DRAFT')
})

test.each(['open', 'inspect', 'view', 'finish'] as const)(
  'rejects a new publication between history and the second pending read during %s', async action => {
    const f = await fixture()
    if (action === 'open') f.state.pending = []
    const preview = action === 'finish' ? await f.inspect() : undefined
    f.bridge.pending.mockImplementationOnce(async () => ({ revisions: f.state.pending }))
      .mockImplementationOnce(async () => {
        // Entire prepare + publish between reads, leaving the same pending
        // snapshot and possibly orphaning the initial prepared operation.
        f.state.history.unshift(row(2, { text: '并发的新版本' }))
        return { revisions: f.state.pending }
      })
    const result = action === 'finish' ? f.finish(preview!) : f[action]()
    await expect(result).rejects.toThrow('VERSION_CONFLICT')
    expect(f.bridge.save).not.toHaveBeenCalled()
    await expect(f.open()).resolves.toMatchObject({ version: 2, text: '并发的新版本' })
    if (preview) await expect(f.finish(preview)).rejects.toThrow('VERSION_CONFLICT')
  },
)

test.each(['changed', 'expired', 'cancelled'])(
  'never returns a read-only revision on a %s second history read', async fault => {
    const f = await fixture()
    f.bridge.history.mockImplementationOnce(async () => ({ revisions: f.state.history }))
      .mockImplementationOnce(async () => {
        if (fault === 'changed') f.base.input.files[0]!.name = '替换.png'
        if (fault === 'expired') f.current.mockReturnValue(false)
        if (fault === 'cancelled') f.controller.abort()
        return { revisions: f.state.history }
      })
    await expect(f.view()).rejects.toThrow(fault === 'expired' ? 'STALE_SESSION'
      : fault === 'cancelled' ? 'CANCELLED' : 'VERSION_CONFLICT')
    expect(f.bridge.save).not.toHaveBeenCalled()
  },
)

test.each(['missing', 'ambiguous'])(
  'allows a frozen committed view without consuming a %s pending save', async fault => {
    const f = await fixture()
    if (fault === 'missing') f.target.missing.push(files[1]!.localFileId)
    else f.state.pending.push(row(0, { expectedVersion: 1 }))
    const previous = structuredClone(f.state.pending)
    await expect(f.open()).rejects.toThrow('DRAFT_PENDING')
    await expect(f.inspect()).rejects.toThrow(fault === 'missing' ? 'MISSING_ORIGINAL' : 'DRAFT_PENDING')
    const view = await f.view()
    expect(view).toEqual({ version: 1, text: f.base.input.text, files: f.base.input.files })
    expect(Object.isFrozen(view) && Object.isFrozen(view.files) && view.files.every(Object.isFrozen)).toBe(true)
    expect(Object.isFrozen(f.base.input.files[0])).toBe(false)
    expect(f.state.pending).toEqual(previous)
    expect(f.bridge.save).not.toHaveBeenCalled()
    await expect(f.open()).rejects.toThrow('DRAFT_PENDING')
  },
)

test('the committed viewer identifies the newest intact revision without changing the editing baseline', async () => {
  const f = await fixture()
  f.state.pending = []
  const damaged = row(3, { files: [files[1]!] })
  damaged.missing.push(files[1]!.localFileId)
  f.state.history = [row(2, { text: '最后完好版' }), damaged, f.base]
  f.bridge.history.mockResolvedValueOnce({ revisions: [...f.state.history].reverse() })
  await expect(f.view()).resolves.toEqual({ version: 2, text: '最后完好版', files: [] })
  await expect(f.open()).rejects.toThrow('MISSING_ORIGINAL')
  f.state.history = [f.base, damaged]
  await expect(f.view()).rejects.toThrow('DAMAGED_DRAFT')
  f.state.history = [f.base]
  f.base.missing.push(files[0]!.localFileId)
  await expect(f.view()).rejects.toThrow('MISSING_ORIGINAL')
  f.state.history = [row(1, { external: [{ kind: 'external', locator: 'synthetic' }] })]
  await expect(f.view()).rejects.toThrow('UNSUPPORTED_DRAFT')
  f.state.history = []
  await expect(f.view()).rejects.toThrow('DRAFT_NOT_FOUND')
  expect(f.bridge.save).not.toHaveBeenCalled()
})

test.each(['order', 'hash', 'name', 'media', 'bytes', 'key', 'text', 'base', 'base files', 'missing'])(
  'rejects an in-place change to %s between inspection and confirmation', async kind => {
    const f = await fixture()
    const preview = await f.inspect()
    const { input } = f.target
    const file = input.files[1]!
    if (kind === 'order') input.files.reverse()
    if (kind === 'hash') file.sha256 = 'd'.repeat(64)
    if (kind === 'name') file.name += '!'
    if (kind === 'media') file.mediaType = 'image/jpeg'
    if (kind === 'bytes') file.bytes++
    if (kind === 'key') f.target.operationId = crypto.randomUUID()
    if (kind === 'text') input.text = input.text.trim()
    if (kind === 'base') f.base.operationId = crypto.randomUUID()
    if (kind === 'base files') f.base.input.files = []
    if (kind === 'missing') f.target.missing = [file.localFileId]
    expect(preview.files).toEqual(files)
    await expect(f.finish(preview)).rejects.toThrow(kind === 'missing' ? 'MISSING_ORIGINAL' : 'VERSION_CONFLICT')
    expect(f.bridge.save).not.toHaveBeenCalled()
  },
)

test('rejects copied or cross-session confirmations and locks an expired binding', async () => {
  const f = await fixture()
  const second = await fixture()
  const preview = await f.inspect()
  await expect(second.finish(preview)).rejects.toThrow('VERSION_CONFLICT')
  await expect(f.finish(structuredClone(preview))).rejects.toThrow('VERSION_CONFLICT')
  f.current.mockReturnValue(false)
  await expect(f.finish(preview)).rejects.toThrow('STALE_SESSION')
  expect(f.bridge.save).not.toHaveBeenCalled()
  expect(second.bridge.save).not.toHaveBeenCalled()
})

test.each(['order', 'missing', 'operation', 'base', 'orphan', 'expired', 'cancelled', 'lost'])(
  'refuses to report recovery after a write with %s fault', async fault => {
    const f = await fixture()
    const preview = await f.inspect()
    f.state.afterSave = () => {
      const head = f.state.history[1]!
      if (fault === 'order') head.input.files.reverse()
      if (fault === 'missing') head.missing = [files[0]!.localFileId]
      if (fault === 'operation') head.operationId = crypto.randomUUID()
      if (fault === 'base') f.base.input.text += '!'
      if (fault === 'orphan') f.state.pending = [f.other]
      if (fault === 'expired') f.current.mockReturnValue(false)
      if (fault === 'cancelled') f.controller.abort()
      if (fault === 'lost') throw new Error('synthetic')
    }
    const code = fault === 'expired' ? 'STALE_SESSION' : fault === 'cancelled' ? 'CANCELLED'
      : fault === 'missing' ? 'MISSING_ORIGINAL' : fault === 'lost' ? 'STORAGE_UNAVAILABLE' : 'INVALID_RESPONSE'
    await expect(f.finish(preview)).rejects.toThrow(code)
    expect(f.bridge.save).toHaveBeenCalledOnce()
  },
)
