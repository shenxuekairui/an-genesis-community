import { expect, test } from 'vitest'
import { exampleSources, partialReceipt } from '../../../contracts/examples.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { prepareNote } from './note-proof.ts'
import { acceptReceipt, nextStep, startReplay } from './source-replay.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const body = '  合成观测 🧪\n第二行  '
const key = id(10)
const receipt = { recordId: id(11), revisionId: id(12), version: 1 }
const refs = [{ sourceId: id(13), version: 1 }, { sourceId: partialReceipt.sourceId, version: 1 }]

function fixture() {
  const checked = [id(20), id(21)]
  const files = exampleSources.find(item => item.kind === 'managed')!.files
  let journal = startReplay({ draftId: id(14), expectedVersion: 0, text: body, files, external: [] },
    [...checked, id(22)])
  const text = nextStep(journal, [])
  if (text.kind !== 'create') throw new Error('Missing text')
  journal = acceptReceipt(journal, text, { ...refs[0], files: [] })
  const photo = nextStep(journal, checked.slice(0, 1))
  if (photo.kind !== 'create') throw new Error('Missing photo')
  const pending = acceptReceipt(journal, photo, partialReceipt)
  const upload = nextStep(pending, checked)
  if (upload.kind !== 'upload') throw new Error('Missing upload')
  journal = acceptReceipt(pending, upload, { ...refs[1], files: [{ ...partialReceipt.files[0], state: 'verified' }] })
  const createdAt = '2026-12-24T00:00:00.000Z'
  const snapshot: RecordDetail = {
    ...receipt, kind: 'note', body, sourceRefs: structuredClone(refs), execution: 'draft', filing: 'unfiled',
    occurred: { precision: 'unknown', localDate: null }, createdAt, modifiedAt: createdAt,
    sections: {}, relatedIds: [], events: [], mergedInto: null, mergedIds: [],
  }
  const row = { revisionId: receipt.revisionId, version: 1, action: 'create', snapshot }
  const proof = prepareNote(journal, checked, key)
  return { journal, checked, pending, row, proof }
}

test('requires complete readback, verified slots, an independent key and no existing target', () => {
  const { journal, checked, pending } = fixture()
  expect(() => prepareNote(pending, checked, key)).toThrow()
  expect(() => prepareNote(journal, checked.slice(0, 1), key)).toThrow()
  expect(() => prepareNote(journal, [...checked].reverse(), key)).toThrow()
  for (const other of ['', 'bad', ...journal.keys]) expect(() => prepareNote(journal, checked, other)).toThrow()
  journal.reference = { key: id(30), targets: [{ id: id(31), baseVersion: 1 }] }
  expect(() => prepareNote(journal, checked, key)).toThrow()
})

test('preserves exact input, ordered whole sources and the original key across mutations and later edits', () => {
  const { journal, checked, row, proof } = fixture()
  journal.input.text = 'changed'
  journal.receipts.reverse()
  checked.length = 0
  const outbound = proof.command
  outbound.body = 'changed'
  outbound.sourceRefs![0]!.sourceId = id(40)
  expect(Reflect.set(proof, 'key', id(41))).toBe(false)
  expect(proof.key).toBe(key)
  expect(proof.command).toEqual({ kind: 'note', body, sourceRefs: refs })
  const reply = { ...receipt }
  const edit = { action: 'edit', revisionId: id(42), version: 2,
    snapshot: { ...row.snapshot, revisionId: id(42), version: 2, body: 'later', sourceRefs: [] } }
  const result = proof.verify(reply, { items: [row, edit] })
  reply.recordId = id(43)
  row.snapshot.body = 'changed'
  expect(result).toEqual(receipt)
  expect(() => proof.verify(receipt, { items: [row, edit] })).toThrow()
})

test('a photo alone creates a note with an empty body and no implicit execution', () => {
  const { journal, checked } = fixture()
  journal.input.text = ''
  journal.receipts.shift()
  journal.keys.shift()
  expect(prepareNote(journal, checked.slice(1), key).command).toEqual({
    kind: 'note', body: '', sourceRefs: refs.slice(1),
  })
})

test('requires exactly one matching create revision and an unambiguous v1 receipt without run', () => {
  const { proof, row } = fixture()
  for (const reply of [null, { items: [receipt] }, { ...receipt, version: 2 },
    { ...receipt, runId: id(55) }, { ...receipt, revisionId: id(56) }, { ...receipt, recordId: id(57) }]) {
    expect(() => proof.verify(reply, { items: [row] })).toThrow()
  }
  for (const history of [null, {}, { items: [] }, { items: [row, row] },
    { items: [row, { ...row, revisionId: id(58) }] }, { items: [row, { ...row, version: 2 }] },
    { items: [{ ...row, action: 'reference' }] }, { items: [{ ...row, snapshot: null }] }]) {
    expect(() => proof.verify(receipt, history)).toThrow()
  }
})

test('rejects wrong identity, changed text, unrelated side effects and any change in source coverage', () => {
  const { proof, row } = fixture()
  const [text, file] = refs
  for (const change of [
    { version: 2 }, { recordId: id(60) }, { revisionId: id(61) }, { runId: id(62) },
    { body: body.trim() }, { kind: 'experiment' }, { execution: 'running' }, { mergedInto: id(63) },
    { sourceRefs: [file, text] }, { sourceRefs: [text] }, { sourceRefs: [...refs, { sourceId: id(64), version: 1 }] },
    { sourceRefs: [{ ...text, version: 2 }, file] }, { sourceRefs: [text, text] },
    { sourceRefs: [{ ...text, locator: { kind: 'text', start: 0, end: 2 } }, file] },
  ]) {
    const snapshot = { ...row.snapshot, ...change }
    expect(() => proof.verify(receipt, { items: [{ ...row, snapshot }] })).toThrow()
  }
})
