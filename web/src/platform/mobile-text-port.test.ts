import { expect, test, vi } from 'vitest'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { openDeviceDrafts } from './device-drafts.ts'
import { mobileTextPort } from './mobile-text-port.ts'

type Bridge = NonNullable<Parameters<typeof openDeviceDrafts>[2]>
const draftId = crypto.randomUUID()
const input: DraftInput = { draftId, expectedVersion: 0, text: '合成草稿🧪\n  第二行  ', files: [], external: [] }
const receipt = { draftId, version: 1, state: { state: 'local' } }

async function editor(version = 0) {
  const generation = crypto.randomUUID()
  const current = vi.fn(() => true)
  const lifetime = new AbortController()
  const expire = vi.fn()
  const save = vi.fn<Bridge['save']>(async ({ input }) => ({
    draftId, version: input.expectedVersion + 1, operationId: crypto.randomUUID(),
  }))
  const store = await openDeviceDrafts(exampleSession, current, {
    bind: async () => ({ generation }), save,
    history: vi.fn(), pending: vi.fn(), ids: vi.fn(), recover: vi.fn(),
  })
  const port = mobileTextPort(store, draftId, version, lifetime.signal, expire)
  const seen = vi.fn()
  const stop = port.subscribe(seen)
  return { port, current, save, seen, stop, lifetime, expire, generation }
}

test('only local receipts move the baseline, preserving text and isolating subscribers', async () => {
  const { port, generation, save, seen, stop } = await editor()
  const next = vi.fn()
  port.subscribe(snapshot => {
    snapshot.state = { state: 'synced' }
    throw new Error('observer')
  })
  port.subscribe(next)
  const source = structuredClone(input)
  const write = port.save(source)
  source.text = '新编辑'
  expect(seen).not.toHaveBeenCalled()
  await expect(write).resolves.toEqual(receipt)
  expect(save).toHaveBeenCalledWith({ generation, input })
  expect(seen).toHaveBeenCalledWith(receipt)
  expect(next).toHaveBeenCalledWith(receipt)
  stop()
  await expect(port.save(input)).rejects.toThrow('DRAFT_BASELINE_MISMATCH')
  await expect(port.save({ ...source, expectedVersion: 1 })).resolves.toEqual({ ...receipt, version: 2 })
  expect(seen).toHaveBeenCalledOnce()
  expect(next).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledTimes(2)
})

test('an existing editor rejects foreign drafts, wrong versions, overlapping saves and unsupported payloads', async () => {
  const { port, save, seen } = await editor(3)
  const edit = { ...input, expectedVersion: 3 }
  const file = { localFileId: crypto.randomUUID(), name: 'x.jpg', mediaType: 'image/jpeg', bytes: 3, sha256: '1'.repeat(64) }
  await expect(port.save(input)).rejects.toThrow('DRAFT_BASELINE_MISMATCH')
  await expect(port.save({ ...edit, draftId: crypto.randomUUID() })).rejects.toThrow('DRAFT_BASELINE_MISMATCH')
  await expect(port.save({ ...edit, files: [file] })).rejects.toThrow('INVALID_INPUT')
  await expect(port.save({ ...edit, external: [{ kind: 'external', locator: '合成' }] })).rejects.toThrow('INVALID_INPUT')
  await expect(port.save({ ...edit, text: '  ' })).rejects.toThrow('INVALID_INPUT')
  await expect(port.retry(draftId, 3)).rejects.toThrow('PORT_UNAVAILABLE')
  await expect(port.cancel(draftId, 3)).rejects.toThrow('PORT_UNAVAILABLE')
  expect(save).not.toHaveBeenCalled()
  expect(seen).not.toHaveBeenCalled()
  const first = port.save(edit)
  await expect(port.save(edit)).rejects.toThrow('DRAFT_BUSY')
  await expect(first).resolves.toEqual({ ...receipt, version: 4 })
  expect(save).toHaveBeenCalledOnce()
  expect(seen).toHaveBeenCalledOnce()
})

test('storage failure, version conflict and a mismatched receipt never advance the baseline', async () => {
  const { port, save, seen, expire } = await editor()
  save.mockRejectedValueOnce(new Error('STORAGE_FULL')).mockRejectedValueOnce(new Error('VERSION_CONFLICT'))
    .mockResolvedValueOnce({ draftId, operationId: crypto.randomUUID(), version: 2 })
  for (const code of ['STORAGE_FULL', 'VERSION_CONFLICT', 'INVALID_RESPONSE']) {
    await expect(port.save(input)).rejects.toThrow(code)
  }
  expect(seen).not.toHaveBeenCalled()
  expect(expire).not.toHaveBeenCalled()
  await expect(port.save(input)).resolves.toEqual(receipt)
})

test('aborted operations withhold late results without claiming rollback or leaking the reason', async () => {
  const { port, seen, save, expire } = await editor()
  const request = new AbortController()
  const write = port.save(input, request.signal)
  request.abort(new Error('private'))
  await expect(write).rejects.toMatchObject({ name: 'AbortError', message: 'CANCELLED' })
  await expect(port.save(input, request.signal)).rejects.toThrow(/^CANCELLED$/)
  expect(save).toHaveBeenCalledOnce()
  expect(seen).not.toHaveBeenCalled()
  expect(expire).not.toHaveBeenCalled()
  await expect(port.save(input)).resolves.toEqual(receipt)
})

test.each(['STALE_SESSION', 'SESSION_EXPIRED', 'relogin'])('%s revokes this editor once and suppresses receipts', async code => {
  const { port, seen, save, current, expire } = await editor()
  if (code !== 'relogin') save.mockRejectedValueOnce(new Error(code))
  const write = port.save(input)
  if (code === 'relogin') current.mockReturnValue(false)
  await expect(write).rejects.toThrow(code === 'relogin' ? 'STALE_SESSION' : code)
  current.mockReturnValue(true)
  await expect(port.save(input)).rejects.toThrow('STALE_SESSION')
  expect(expire).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledOnce()
  expect(seen).not.toHaveBeenCalled()
})

test.each([false, true])('closed editors cannot publish or expire a replacement login (stale reply %s)', async stale => {
  const { port, seen, save, lifetime, expire } = await editor()
  if (stale) save.mockRejectedValueOnce(new Error('SESSION_EXPIRED'))
  const write = port.save(input)
  lifetime.abort()
  await expect(write).rejects.toThrow(stale ? 'SESSION_EXPIRED' : 'CANCELLED')
  await expect(port.save(input)).rejects.toThrow()
  expect(save).toHaveBeenCalledOnce()
  expect(seen).not.toHaveBeenCalled()
  expect(expire).not.toHaveBeenCalled()
})
