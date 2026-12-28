import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../../contracts/core.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { buildIntakeManifest, toCreateSources } from '../features/intake-files/index.ts'
import { createSessionClient } from '../platform/session-client.ts'
import { runSourceAttempt } from './source-attempt.ts'
import { checkpointReplay, replayKeyCount, startReplay } from './source-replay.ts'
import { prepareOriginals } from './originals.ts'

const id = (): string => crypto.randomUUID()
const { userId, spaceId, maxFileBytes } = exampleSession
const address = { instanceId: 'test', userId, spaceId, draftId: id(), version: 1 }

async function originals() {
  const files = ['first', 'other', 'first'].map(value => ({
    kind: 'managed' as const, file: new File([value], '重名.bin'), localFileId: id(),
  }))
  const plan = toCreateSources(await buildIntakeManifest(files))
  expect(plan.blockedPositions).toEqual([])
  const input = { draftId: address.draftId, expectedVersion: 0, text: '', files: plan.managed!.files, external: [] }
  return { input, slots: new Map(files.map(f => [f.localFileId, f.file])) }
}

test('A10 files retain distinct operation keys after losing a middle upload response', async () => {
  const { input, slots } = await originals()
  const controller = new AbortController()
  const initial = await prepareOriginals(input, slots, maxFileBytes, controller.signal)
  const keys = Array.from({ length: replayKeyCount(initial.input) }, id)
  let saved = await checkpointReplay(address, startReplay(initial.input, keys))
  const receipt: SourceReceipt = {
    sourceId: id(), version: 1,
    files: input.files.toReversed().map(file => ({
      fileId: id(), localFileId: file.localFileId, state: 'pending' as const,
    })),
  }
  const uploads: { body: string, key: string | null, position: number }[] = []
  const calls: string[] = []
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'mock' } })
    calls.push(init!.method!)
    if (init!.method === 'POST') return Response.json(receipt, { status: 201 })
    if (init!.method === 'PUT') {
      const slot = receipt.files.find(f => String(url).endsWith('/' + f.fileId))!
      const position = input.files.findIndex(f => f.localFileId === slot.localFileId)
      uploads.push({
        position, key: new Headers(init!.headers).get('Idempotency-Key'), body: await (init!.body as Blob).text(),
      })
      slot.state = 'verified'
      if (position === 1) throw new Error('simulated lost acknowledgement')
    }
    return Response.json(receipt)
  })
  const host: Parameters<typeof runSourceAttempt>[2] = {
    account: await client.current(), client, signal: controller.signal, owns: () => true,
    read: async (_, key) => initial.blobs.get(key),
    replace: async (_, expected, next) => {
      if (expected !== saved.digest) return false
      saved = structuredClone(next)
      return true
    },
  }
  await expect(runSourceAttempt(address, saved, host)).rejects.toThrow('NETWORK_INTERRUPTED')
  expect((await runSourceAttempt(address, saved, host)).kind).toEqual('received')
  expect(calls).toEqual(['POST', 'PUT', 'PUT', 'GET', 'PUT'])
  expect(uploads).toEqual(['first', 'other', 'first'].map((body, position) => ({
    body, key: keys[position + 1], position,
  })))
})

test('freeze the selected slots before the first asynchronous read without retaining File metadata', async () => {
  const { input, slots } = await originals()
  const original = structuredClone(input)
  const prepared = prepareOriginals(input, slots, maxFileBytes, new AbortController().signal)
  input.files.reverse()
  input.text = 'aside'
  slots.clear()
  const { input: snapshot, blobs } = await prepared
  expect(snapshot).toEqual(original)
  expect([...blobs.keys()]).toEqual(original.files.map(f => f.localFileId))
  expect(await Promise.all([...blobs.values()].map(part => part.text()))).toEqual(['first', 'other', 'first'])
  expect([...blobs.values()].every(blob => !(blob instanceof File))).toBe(true)
})

test('no partial set is returned for a missing, extra, mismatched, oversized or cancelled selection', async () => {
  const { input, slots } = await originals()
  const first = input.files[0]!.localFileId
  const options = new AbortController()
  const check = (values: ReadonlyMap<string, Blob>, max = maxFileBytes) =>
    prepareOriginals(input, values, max, options.signal)
  await expect(check(slots, 4)).rejects.toThrow('FILE_TOO_LARGE')
  await expect(check(new Map(slots).set(id(), new File([], 'extra')))).rejects.toThrow('INVALID_SLOT_SET')
  const wrong = new Map(slots)
  wrong.delete(first)
  wrong.set(id(), slots.get(first)!)
  await expect(check(wrong)).rejects.toThrow('MISSING_ORIGINAL')
  for (const bytes of ['bad', 'other']) {
    await expect(check(new Map(slots).set(first, new File([bytes], '重名.bin')))).rejects.toThrow('DAMAGED_ORIGINAL')
  }
  const pending = check(slots)
  options.abort(new Error('cancel'))
  await expect(pending).rejects.toThrow()
  await expect(check(slots)).rejects.toThrow()
})

test('an external-only draft needs no local bytes, a managed empty file retains its own slot', async () => {
  const signal = new AbortController().signal
  const input = {
    draftId: id(), expectedVersion: 0, text: '', files: [],
    external: [{ kind: 'external' as const, locator: 'mock/device/1' }],
  }
  expect((await prepareOriginals(input, new Map(), maxFileBytes, signal)).blobs.size).toBe(0)
  const file = new File([], '空.bin')
  const localFileId = id()
  const manifest = await buildIntakeManifest([{ kind: 'managed', file, localFileId }])
  const managed = toCreateSources(manifest).managed!
  const prepared = await prepareOriginals({ ...input, files: managed.files }, new Map([[localFileId, file]]), maxFileBytes, signal)
  expect(prepared.blobs.get(localFileId)?.size).toBe(0)
})
