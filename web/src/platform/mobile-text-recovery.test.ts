import { expect, test, vi } from 'vitest'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { buildMobileCaptureDraftText } from '../features/mobile-capture/mobile-capture-state.ts'
import { openDeviceDrafts } from './device-drafts.ts'
import { finishPendingText, inspectPendingText, listMobileDrafts, loadMobileText } from './mobile-text-recovery.ts'

type Bridge = NonNullable<Parameters<typeof openDeviceDrafts>[2]>
const generation = crypto.randomUUID()
const draftId = crypto.randomUUID()
const other = crypto.randomUUID()
const localFileId = crypto.randomUUID()
const file = { localFileId, name: '图.png', mediaType: 'image/png', bytes: 4, sha256: 'a'.repeat(64) }

function revision(version: number, props: Partial<DraftInput> = {}, missing: string[] = []) {
  const input: DraftInput = {
    draftId, expectedVersion: Math.max(0, version - 1), text: '记录', files: [], external: [], ...props,
  }
  return { version, input, missing, operationId: crypto.randomUUID() }
}

async function fixture() {
  const controller = new AbortController()
  const current = vi.fn(() => true)
  const bridge = {
    bind: vi.fn<Bridge['bind']>().mockResolvedValue({ generation }),
    ids: vi.fn<Bridge['ids']>().mockResolvedValue({ ids: [other, draftId] }),
    history: vi.fn<Bridge['history']>().mockResolvedValue({ revisions: [revision(1)] }),
    pending: vi.fn<Bridge['pending']>().mockResolvedValue({ revisions: [] }),
    recover: vi.fn<Bridge['recover']>(),
    save: vi.fn<Bridge['save']>(),
  }
  const store = await openDeviceDrafts(exampleSession, current, bridge)
  const list = () => listMobileDrafts(store, controller.signal)
  const load = () => loadMobileText(store, draftId, controller.signal)
  const inspect = () => inspectPendingText(store, draftId, controller.signal)
  const finish = (value: Awaited<ReturnType<typeof inspect>>) => finishPendingText(store, value, controller.signal)
  return { bridge, list, load, controller, current, inspect, finish }
}

test('lists native IDs in order without resolving or writing any pending content', async () => {
  const { bridge, list } = await fixture()
  expect(await list()).toEqual([other, draftId])
  expect(bridge.ids).toHaveBeenCalledWith({ generation })
  expect(bridge.pending).not.toHaveBeenCalled()
  expect(bridge.history).not.toHaveBeenCalled()
  expect(bridge.save).not.toHaveBeenCalled()
  bridge.ids.mockResolvedValue({ ids: [draftId, draftId] })
  await expect(list()).rejects.toThrow('INVALID_RESPONSE')
})

test('restores the newest committed text exactly once without interpreting its first line', async () => {
  const { bridge, load } = await fixture()
  const text = buildMobileCaptureDraftText('  合成 🧪', '\n首行\r\n\tA\u0301  \n')
  bridge.history.mockResolvedValue({ revisions: [revision(1), revision(3, { text }), revision(2)] })
  bridge.pending.mockResolvedValue({ revisions: [revision(0, { draftId: other })] })
  const restored = await load()
  expect(restored).toEqual({ version: 3, text })
  expect(buildMobileCaptureDraftText('', restored.text)).toBe(text)
  expect(bridge.history).toHaveBeenCalledWith({ generation, draftId })
  expect(bridge.pending).toHaveBeenCalledWith({ generation })
  expect(bridge.save).not.toHaveBeenCalled()
  expect(bridge.recover).not.toHaveBeenCalled()
})

test('refuses pending-only drafts and interrupted commits appearing during the read', async () => {
  const { bridge, load } = await fixture()
  bridge.history.mockResolvedValue({ revisions: [] })
  bridge.pending.mockResolvedValueOnce({ revisions: [revision(0)] })
  await expect(load()).rejects.toThrow('DRAFT_PENDING')
  expect(bridge.history).not.toHaveBeenCalled()
  bridge.history.mockImplementationOnce(async () => {
    bridge.pending.mockResolvedValue({ revisions: [revision(0, { expectedVersion: 1 })] })
    return { revisions: [revision(1)] }
  })
  await expect(load()).rejects.toThrow('DRAFT_PENDING')
  expect(bridge.save).not.toHaveBeenCalled()
})

test.each(['advance', 'replace'])('refuses a concurrent %s hidden between two empty pending reads', async mode => {
  const { bridge, load } = await fixture()
  const first = revision(1)
  const revisions = [first]
  bridge.history.mockResolvedValue({ revisions })
  bridge.pending.mockResolvedValueOnce({ revisions: [] }).mockImplementationOnce(async () => {
    if (mode === 'advance') revisions.push(revision(2))
    else first.input.text = '同版本被更改'
    return { revisions: [] }
  })
  await expect(load()).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.history).toHaveBeenCalledTimes(2)
  expect(bridge.save).not.toHaveBeenCalled()
})

test('accepts reordered history snapshots without mutating the bridge result', async () => {
  const { bridge, load } = await fixture()
  const first = revision(1)
  const second = revision(2, { text: '第二版' })
  const rows = [second, first]
  bridge.history.mockResolvedValueOnce({ revisions: rows }).mockResolvedValueOnce({ revisions: [first, second] })
  await expect(load()).resolves.toEqual({ version: 2, text: second.input.text })
  expect(rows).toEqual([second, first])
})

test('never edits partial histories or falls back from unsupported content to older text', async () => {
  const { bridge, load } = await fixture()
  for (const revisions of [
    [revision(2, { files: [file] }), revision(1)],
    [revision(2), revision(1, { files: [file] }, [localFileId])],
    [revision(2, { external: [{ kind: 'external', locator: 'synthetic' }] }), revision(1)],
  ]) {
    bridge.history.mockResolvedValueOnce({ revisions })
    await expect(load()).rejects.toThrow('UNSUPPORTED_DRAFT')
  }
  bridge.history.mockResolvedValueOnce({ revisions: [] })
  await expect(load()).rejects.toThrow('DRAFT_NOT_FOUND')
  bridge.history.mockResolvedValueOnce({ revisions: [revision(3), revision(1)] })
  await expect(load()).rejects.toThrow('DAMAGED_DRAFT')
  bridge.history.mockResolvedValueOnce({ revisions: [revision(1, { draftId: other })] })
  await expect(load()).rejects.toThrow('INVALID_RESPONSE')
  expect(bridge.save).not.toHaveBeenCalled()
})

test('discards late reads and never exposes an abort reason or results from the previous session', async () => {
  const { load, controller, bridge, list } = await fixture()
  bridge.history.mockImplementationOnce(async () => {
    controller.abort(new Error('private'))
    return { revisions: [revision(1)] }
  })
  const cancelled = { name: 'AbortError', message: 'CANCELLED' }
  await expect(load()).rejects.toMatchObject(cancelled)
  await expect(list()).rejects.toMatchObject(cancelled)
  expect(bridge.ids).not.toHaveBeenCalled()
  const second = await fixture()
  const result = second.list()
  second.current.mockReturnValue(false)
  await expect(result).rejects.toThrow('STALE_SESSION')
  second.current.mockReturnValue(true)
  await expect(second.load()).rejects.toThrow('STALE_SESSION')
})

async function prepared(expectedVersion = 1) {
  const f = await fixture()
  const row = revision(0, { expectedVersion, text: '  原文 🧪\r\n\tA\u0301 \n' })
  const previous = expectedVersion ? [revision(1)] : []
  const committed = { ...row, version: expectedVersion + 1 }
  const unrelated = revision(0, { draftId: other })
  f.bridge.history.mockResolvedValue({ revisions: previous })
  f.bridge.pending.mockResolvedValue({ revisions: [unrelated, row] })
  f.bridge.save.mockImplementation(async () => {
    f.bridge.pending.mockResolvedValue({ revisions: [unrelated] })
    f.bridge.history.mockResolvedValue({ revisions: [committed, ...previous] })
    return { draftId, operationId: row.operationId, version: committed.version }
  })
  return { ...f, row, previous, committed }
}

test.each([0, 1])('explicitly resumes one exact operation after version %i and verifies its history', async version => {
  const { row, inspect, finish, bridge, load } = await prepared(version)
  const preview = await inspect()
  const { text } = row.input
  expect(preview).toEqual({ draftId, operationId: row.operationId, expectedVersion: version, text })
  expect(Object.isFrozen(preview)).toBe(true)
  expect(bridge.save).not.toHaveBeenCalled()
  const first = finish(preview)
  await expect(finish(preview)).rejects.toThrow('VERSION_CONFLICT')
  await expect(first).resolves.toEqual({ version: version + 1, text })
  expect(bridge.save).toHaveBeenCalledExactlyOnceWith({ generation, input: row.input })
  expect(await load()).toEqual({ version: version + 1, text })
})

test('only a single unchanged text-only operation at a continuous head may be offered', async () => {
  const { row, bridge, inspect } = await prepared()
  bridge.pending.mockResolvedValueOnce({ revisions: [row, revision(0, { expectedVersion: 1 })] })
  await expect(inspect()).rejects.toThrow('DRAFT_PENDING')
  bridge.pending.mockResolvedValueOnce({ revisions: [revision(0, { files: [file] }, [localFileId])] })
  await expect(inspect()).rejects.toThrow('UNSUPPORTED_DRAFT')
  bridge.history.mockResolvedValueOnce({ revisions: [revision(1, { external: [{ kind: 'external', locator: 'x' }] })] })
  await expect(inspect()).rejects.toThrow('UNSUPPORTED_DRAFT')
  bridge.history.mockResolvedValueOnce({ revisions: [revision(2)] })
  await expect(inspect()).rejects.toThrow('DAMAGED_DRAFT')
  bridge.history.mockResolvedValueOnce({ revisions: [] })
  await expect(inspect()).rejects.toThrow('VERSION_CONFLICT')
  bridge.pending.mockResolvedValueOnce({ revisions: [row] }).mockResolvedValueOnce({ revisions: [] })
  await expect(inspect()).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.save).not.toHaveBeenCalled()
})

test.each(['inspect', 'finish'])('a concurrent commit during %s invalidates the unchanged pending operation', async phase => {
  const { row, previous, bridge, inspect, finish } = await prepared()
  const preview = phase === 'finish' ? await inspect() : undefined
  bridge.pending.mockResolvedValueOnce({ revisions: [row] }).mockImplementationOnce(async () => {
    previous.push(revision(2, { text: '并发保存' }))
    return { revisions: [row] }
  })
  await expect(preview ? finish(preview) : inspect()).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.save).not.toHaveBeenCalled()
})

test('confirmation cannot cross sessions, pending changes, or a replaced base revision', async () => {
  const { row, bridge, inspect, finish, previous } = await prepared()
  const next = await prepared()
  const preview = await inspect()
  await expect(next.finish(preview)).rejects.toThrow('VERSION_CONFLICT')
  expect(next.bridge.save).not.toHaveBeenCalled()
  for (const pending of [
    { ...row, input: { ...row.input, text: row.input.text.trim() } },
    { ...row, operationId: crypto.randomUUID() },
    { ...row, input: { ...row.input, expectedVersion: 0 } },
  ]) {
    const current = await inspect()
    bridge.pending.mockResolvedValueOnce({ revisions: [pending] })
    await expect(finish(current)).rejects.toThrow('VERSION_CONFLICT')
  }
  previous[0]!.input.text = '另一份基线'
  await expect(finish(preview)).rejects.toThrow('VERSION_CONFLICT')
  expect(bridge.save).not.toHaveBeenCalled()
})

test.each(['operation', 'text', 'pending', 'version', 'abort', 'lost reply'])(
  'never reports recovery on a mismatched or incomplete write: %s', async fault => {
    const { inspect, finish, bridge, committed, row, controller } = await prepared(0)
    const preview = await inspect()
    bridge.save.mockImplementationOnce(async () => {
      const head = structuredClone(committed)
      if (fault === 'operation') head.operationId = crypto.randomUUID()
      if (fault === 'text') head.input.text += '!'
      const revisions = fault === 'version' ? [revision(2), head] : [head]
      bridge.history.mockResolvedValue({ revisions })
      if (fault !== 'pending') bridge.pending.mockResolvedValue({ revisions: [] })
      if (fault === 'abort') controller.abort()
      if (fault === 'lost reply') throw new Error('lost')
      return { draftId, operationId: row.operationId, version: 1 }
    })
    const code = fault === 'abort' ? 'CANCELLED' : fault === 'lost reply' ? 'STORAGE_UNAVAILABLE'
      : fault === 'pending' ? 'DRAFT_PENDING' : 'INVALID_RESPONSE'
    await expect(finish(preview)).rejects.toThrow(code)
    expect(bridge.save).toHaveBeenCalledOnce()
  },
)
