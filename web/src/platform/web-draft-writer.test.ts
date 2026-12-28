import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import type { DraftSnapshot } from '../../../contracts/drafts.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { openWebDraftWriter } from './web-draft-writer.ts'

const { userId, spaceId } = exampleSession
const owner = { instanceId: 'test', userId, spaceId, generation: randomUUID() }
const draft = { draftId: randomUUID(), expectedVersion: 0, text: '合成输入', files: [], external: [] }
const valid: DraftSnapshot = { draftId: draft.draftId, version: 1, state: { state: 'local' } }

async function setup() {
  const lifetime = new AbortController()
  let resolve!: (value: DraftSnapshot) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<DraftSnapshot>((yes, no) => { resolve = yes; reject = no })
  const pending = { promise, resolve, reject }
  const save = vi.fn(async () => pending.promise)
  const active = vi.fn(async () => owner)
  const db = { load: async () => null, active, save }
  const writer = await openWebDraftWriter(db, owner, exampleSession, draft.draftId, lifetime.signal)
  return { writer, lifetime, pending, save, active }
}

test('closing the editor suppresses a late commit and cannot start a second concurrent save', async () => {
  const { writer, lifetime, pending, save } = await setup()
  const first = writer.save(draft)
  await expect(writer.save(draft)).rejects.toThrow('DRAFT_BUSY')
  lifetime.abort(new Error('EDITOR_CLOSED'))
  pending.resolve(valid)
  await expect(first).rejects.toThrow('EDITOR_CLOSED')
  await expect(writer.save(draft)).rejects.toThrow('EDITOR_CLOSED')
  expect(save).toHaveBeenCalledTimes(1)
})

test('an unrelated, skipped or non-local acknowledgement never advances the displayed baseline', async () => {
  for (const invalid of [{ ...valid, draftId: randomUUID() }, { ...valid, version: 3 },
    { ...valid, state: { state: 'synced' as const } }]) {
    const { writer, pending, save } = await setup()
    pending.resolve(invalid)
    await expect(writer.save(draft)).rejects.toThrow('INVALID_RECEIPT')
    save.mockResolvedValueOnce(valid)
    await expect(writer.save(draft)).resolves.toEqual(valid)
  }
})

test('quota failure can be retried but is suppressed after the owner changes', async () => {
  const { writer, pending, save, active } = await setup()
  const full = new DOMException('synthetic', 'QuotaExceededError')
  pending.reject(full)
  await expect(writer.save(draft)).rejects.toThrow('STORAGE_FULL')
  save.mockRejectedValueOnce(full)
  active.mockResolvedValueOnce({ ...owner, generation: randomUUID() })
  await expect(writer.save(draft)).rejects.toThrow('STALE_SESSION')
})
