import { expect, test } from 'vitest'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSources } from '../../../contracts/examples.ts'
import { acceptReceipt, checkpointReplay, restoreReplay, nextStep, replayKeyCount, startReplay } from './source-replay.ts'

const key = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const draft: DraftInput = {
  draftId: key(1), expectedVersion: 0, text: ' \n记录 🧪 ', files: [],
  external: [{ kind: 'external', locator: ' 设备 A / 未核实 ', details: { note: '外链' } }],
}
const keys = [key(2), key(3)]
const receipt = { sourceId: key(4), version: 1, files: [] }

test('K2 journals snapshot user input, reserve exactly one key per action and never open external locations', () => {
  expect(replayKeyCount(draft)).toEqual(2)
  const local = structuredClone(draft)
  const allocated = [...keys]
  const saved = startReplay(local, allocated)
  local.text = '后来的输入'
  local.external[0]!.locator = '另一个位置'
  allocated.reverse()
  const first = nextStep(saved, [])
  if (first.kind !== 'create') throw new Error('expected creation')
  expect(first.source).toEqual({ kind: 'text', text: draft.text })
  const recorded = acceptReceipt(saved, first, receipt)
  expect(nextStep(saved, [])).toEqual(first)
  expect(nextStep(recorded, [])).toMatchObject({ kind: 'check', key: key(2), sourceId: key(4), version: 1 })
  const second = nextStep(recorded, [key(2)])
  if (second.kind !== 'create') throw new Error('expected external')
  expect(second.source).toEqual(draft.external[0])
  expect(() => acceptReceipt(recorded, second, receipt)).toThrow()
  expect(() => nextStep(recorded, [key(3)])).toThrow()
  expect(() => nextStep(recorded, [key(2), key(3)])).toThrow()
  const done = acceptReceipt(recorded, second, { ...receipt, sourceId: key(5) })
  expect(nextStep(done, keys)).toEqual({
    kind: 'received', refs: [{ sourceId: key(4), version: 1 }, { sourceId: key(5), version: 1 }],
  })
})

test('corrupt or incomplete journals cannot skip requests or report receipt', () => {
  for (const wrong of [[], [key(2)], [key(2), key(2)], [key(2), 'not-uuid'], [...keys, key(4)]]) {
    expect(() => startReplay(draft, wrong)).toThrow()
  }
  const saved = startReplay(draft, keys)
  for (const bad of [
    { ...saved, receipts: [receipt, receipt] },
    { ...saved, receipts: [{ ...receipt, files: [{ localFileId: key(5), fileId: key(6), state: 'verified' }] }] },
    { ...saved, sequence: -1 },
    { ...saved, sequence: 1, receipts: [{ ...receipt, version: 2 }] },
    { ...saved, keys: [key(2), key(2)] },
  ]) expect(() => nextStep(bad as typeof saved, [])).toThrow()
  const create = nextStep(saved, [])
  if (create.kind !== 'create') throw new Error('expected creation')
  create.source = { kind: 'text', text: '被替换的请求' }
  expect(() => acceptReceipt(saved, create, receipt)).toThrow()
  expect(nextStep(saved, [])).toMatchObject({ source: { text: draft.text } })
})

test('rejects broken unicode, non-finite versions, empty drafts and impossible external dates', () => {
  for (const bad of [
    { text: '\ud800' }, { text: ' \n', external: [] }, { expectedVersion: Infinity },
    { external: [{ kind: 'external', locator: 'x', details: new Date() }] },
    { external: [{ kind: 'external', locator: 'x', details: { checkedAt: '2025-02-29T12:00:00Z' } }] },
    { external: [{ kind: 'external', locator: 'x', device: 'A', details: { device: 'B' } }] },
  ]) expect(() => startReplay({ ...draft, ...bad } as DraftInput, keys)).toThrow('INVALID_DRAFT')
  const source = exampleSources.find(s => s.kind === 'managed')!
  const file = { ...source.files[0]!, name: '🧪'.repeat(255) }
  const input = { ...draft, text: ' ', external: [], files: [file] }
  expect(nextStep(startReplay(input, keys), [])).toMatchObject({ source: { kind: 'managed', files: [file] } })
  file.name += '🧪'
  expect(() => startReplay(input, keys)).toThrow('INVALID_DRAFT')
})

test('stored checkpoints bind the ordered receipts, input and keys to the expected account and version', async () => {
  const owner = { instanceId: 'dev-example', userId: key(9), spaceId: key(10), draftId: draft.draftId, version: 1 }
  let current = startReplay(draft, keys)
  for (const n of [0, 1]) {
    const step = nextStep(current, keys.slice(0, n))
    if (step.kind !== 'create') throw new Error('expected creation')
    current = acceptReceipt(current, step, { ...receipt, sourceId: key(4 + n) })
  }
  const saved = await checkpointReplay(owner, current)
  const recovered = await restoreReplay(owner, structuredClone(saved))
  expect(nextStep(recovered, [])).toMatchObject({ kind: 'check', sourceId: key(4) })
  expect(recovered).toEqual(current)
  for (const changed of [
    { userId: key(11) }, { spaceId: key(12) }, { instanceId: 'dev-another' }, { version: 2 }, { draftId: key(13) },
  ]) await expect(restoreReplay({ ...owner, ...changed }, saved)).rejects.toThrow('DAMAGED_REPLAY')
  for (const corrupt of [
    { receipts: current.receipts.toReversed() },
    { input: { ...draft, text: '更改' } },
    { keys: keys.toReversed() },
  ]) {
    const payload = JSON.stringify({ ...current, ...corrupt })
    await expect(restoreReplay(owner, { ...saved, payload })).rejects.toThrow('DAMAGED_REPLAY')
  }
  await expect(checkpointReplay({ ...owner, version: 2 }, current)).rejects.toThrow('INVALID_REPLAY')
})
