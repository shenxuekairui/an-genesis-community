import { describe, expect, it, vi } from 'vitest'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { openDeviceDrafts } from './device-drafts.ts'

const generation = '00000000-0000-4000-a000-000000000010'
const draftId = '00000000-0000-4000-a000-000000000011'
const operationId = '00000000-0000-4000-a000-000000000012'
const localFileId = '00000000-0000-4000-a000-000000000013'
const batch = '00000000-0000-4000-a000-000000000014'
const file = { localFileId, name: '🧪'.repeat(255), mediaType: 'image/jpeg', bytes: 3, sha256: 'b'.repeat(64) }
const input: DraftInput = {
  draftId, expectedVersion: 2, text: '合成草稿', files: [file],
  external: [{ kind: 'external', locator: 'sim/1', details: { checkedAt: '2024-02-29T00:00:00+08:00' } }],
}
const saved = { draftId, version: 3, operationId }
const row = { version: 3, operationId, input, missing: [localFileId] }
const pending = { ...row, version: 0 }
const slot = { batch, position: 0, localFileId, name: file.name, mediaType: file.mediaType }
const ready = { ...slot, state: 'ready', receipt: file }
const interrupted = { ...slot, position: 1, localFileId: draftId, state: 'interrupted' }
type Bridge = NonNullable<Parameters<typeof openDeviceDrafts>[2]>

function fake() {
  return {
    bind: vi.fn<Bridge['bind']>().mockResolvedValue({ generation }),
    save: vi.fn<Bridge['save']>().mockResolvedValue(saved),
    history: vi.fn<Bridge['history']>().mockResolvedValue({ revisions: [row] }),
    pending: vi.fn<Bridge['pending']>().mockResolvedValue({ revisions: [pending] }),
    ids: vi.fn<Bridge['ids']>().mockResolvedValue({ ids: [draftId] }),
    recover: vi.fn<Bridge['recover']>().mockResolvedValue({ items: [ready, interrupted] }),
  }
}

describe('DeviceDrafts', () => {
  it('binds only the identity, scopes every call and preserves original metadata and missing files', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    const { userId, spaceId } = exampleSession
    expect(bridge.bind).toHaveBeenCalledWith({ userId, spaceId })
    const editing = structuredClone(input)
    const result = drafts.save(editing)
    editing.files.length = 0
    editing.expectedVersion++
    expect(await result).toEqual({ draftId, version: 3, state: { state: 'local' } })
    expect(bridge.save).toHaveBeenCalledWith({ generation, input })
    expect(await drafts.history(draftId)).toEqual([row])
    expect(bridge.history).toHaveBeenCalledWith({ generation, draftId })
    expect(await drafts.pending()).toEqual([pending])
    expect(await drafts.ids()).toEqual([draftId])
    expect(await drafts.recover()).toEqual([ready, interrupted])
    for (const method of [bridge.pending, bridge.ids, bridge.recover]) {
      expect(method).toHaveBeenCalledWith({ generation })
    }
  })

  it('rejects late binding and malformed generations before the first draft access', async () => {
    const bridge = fake()
    const current = vi.fn(() => true)
    const binding = openDeviceDrafts(exampleSession, current, bridge)
    current.mockReturnValue(false)
    await expect(binding).rejects.toThrow('STALE_SESSION')
    bridge.bind.mockResolvedValue({ generation: 'private' })
    await expect(openDeviceDrafts(exampleSession, () => true, bridge)).rejects.toThrow(/^INVALID_RESPONSE$/)
    await expect(openDeviceDrafts(exampleSession, () => false, bridge)).rejects.toThrow('STALE_SESSION')
    expect(bridge.bind).toHaveBeenCalledTimes(2)
  })

  it('drops all in-flight results after a session change and never revives the old handle', async () => {
    const bridge = fake()
    let current = true
    const drafts = await openDeviceDrafts(exampleSession, () => current, bridge)
    const calls = [drafts.save(input), drafts.history(draftId), drafts.pending(), drafts.recover(), drafts.ids()]
    expect(bridge.save).toHaveBeenCalledOnce()
    current = false
    await Promise.all(calls.map(call => expect(call).rejects.toThrow(/^STALE_SESSION$/)))
    current = true
    await expect(drafts.save(input)).rejects.toThrow('STALE_SESSION')
    await expect(drafts.ids()).rejects.toThrow('STALE_SESSION')
    expect(bridge.save).toHaveBeenCalledOnce()
    expect(bridge.ids).toHaveBeenCalledOnce()
  })

  it('suppresses late confirmations on abort without signalling a rollback or exposing the reason', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    const controller = new AbortController()
    const saving = drafts.save(input, controller.signal)
    controller.abort(new Error('private'))
    await expect(saving).rejects.toMatchObject({ name: 'AbortError', message: 'CANCELLED' })
    await expect(drafts.save(input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(bridge.save).toHaveBeenCalledOnce()
    expect(await drafts.history(draftId)).toEqual([row])
  })

  it('requires the requested draft, exact next version and operation UUID before reporting local', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    for (const reply of [
      null, { ...saved, draftId: batch }, { ...saved, version: 4 }, { ...saved, version: '3' },
      { ...saved, operationId: 'private' }, { ...saved, path: 'private' }, { draftId, version: 3 },
    ]) {
      bridge.save.mockResolvedValueOnce(reply)
      await expect(drafts.save(input)).rejects.toThrow(/^INVALID_RESPONSE$/)
    }
  })

  it('rejects invalid inputs without sending them to storage', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    const invalid: DraftInput[] = [
      { ...input, files: [], external: [], text: ' \n' }, { ...input, files: [file, file] },
      { ...input, text: '\ud800' }, { ...input, expectedVersion: Number.MAX_SAFE_INTEGER },
      { ...input, files: [{ ...file, name: file.name + 'a' }] },
      { ...input, files: [{ ...file, bytes: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...input, external: [{ kind: 'external', locator: 'sim', details: { checkedAt: '2023-02-29T00:00:00Z' } }] },
    ]
    for (const value of invalid) await expect(drafts.save(value)).rejects.toThrow(/^INVALID_DRAFT$/)
    await expect(drafts.history('private')).rejects.toThrow(/^INVALID_DRAFT$/)
    expect(bridge.save).not.toHaveBeenCalled()
    expect(bridge.history).not.toHaveBeenCalled()
  })

  it('rejects other drafts, untracked originals, invalid operations and ambiguous versions', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    for (const revisions of [
      [pending], [{ ...row, input: { ...input, draftId: batch } }], [{ ...row, missing: [batch] }],
      [{ ...row, missing: [localFileId, localFileId] }], [row, { ...row, operationId: batch }],
      [{ ...row, input: { ...input, path: 'private' } }], [{ ...row, version: 4 }],
    ]) {
      bridge.history.mockResolvedValueOnce({ revisions })
      await expect(drafts.history(draftId)).rejects.toThrow(/^INVALID_RESPONSE$/)
    }
    for (const revisions of [[row], [pending, pending], [{ ...pending, operationId: 'private' }]]) {
      bridge.pending.mockResolvedValueOnce({ revisions })
      await expect(drafts.pending()).rejects.toThrow(/^INVALID_RESPONSE$/)
    }
    bridge.ids.mockResolvedValueOnce({ ids: [draftId, draftId] })
    await expect(drafts.ids()).rejects.toThrow(/^INVALID_RESPONSE$/)
  })

  it('retains every original on retakes at the same batch position', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    const retake = { ...ready, localFileId: draftId, receipt: { ...file, localFileId: draftId } }
    bridge.recover.mockResolvedValueOnce({ items: [ready, retake] })
    expect(await drafts.recover()).toEqual([ready, retake])
  })

  it('only exposes receipts on ready files with unique IDs and matching metadata', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    for (const items of [
      [{ ...slot, state: 'ready' }], [{ ...ready, state: 'missing' }], [{ ...ready, name: 'wrong' }],
      [{ ...ready, receipt: { ...file, sha256: 'invalid' } }], [{ ...ready, localFileId: batch }],
      [ready, { ...interrupted, localFileId }],
    ]) {
      bridge.recover.mockResolvedValueOnce({ items })
      await expect(drafts.recover()).rejects.toThrow(/^INVALID_RESPONSE$/)
    }
  })

  it('limits native errors to known codes and permanently closes an expired session', async () => {
    const bridge = fake()
    const drafts = await openDeviceDrafts(exampleSession, () => true, bridge)
    bridge.save.mockRejectedValueOnce(new Error('MISSING_ORIGINAL /private'))
    await expect(drafts.save(input)).rejects.toThrow(/^STORAGE_UNAVAILABLE$/)
    bridge.save.mockRejectedValueOnce(new Error('MISSING_ORIGINAL'))
    await expect(drafts.save(input)).rejects.toThrow(/^MISSING_ORIGINAL$/)
    bridge.ids.mockRejectedValueOnce(new Error('SESSION_EXPIRED'))
    await expect(drafts.ids()).rejects.toThrow(/^SESSION_EXPIRED$/)
    await expect(drafts.recover()).rejects.toThrow('STALE_SESSION')
    expect(bridge.recover).not.toHaveBeenCalled()
  })
})
