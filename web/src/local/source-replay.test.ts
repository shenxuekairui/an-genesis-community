import { expect, test } from 'vitest'
import type { CreateSource, SourceReceipt } from '../../../contracts/core.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { acceptReceipt, nextStep, savedSourceState, startReplay } from './source-replay.ts'

type Journal = ReturnType<typeof startReplay>
type Request = Exclude<ReturnType<typeof nextStep>, { kind: 'received' }>
type Expected =
  | { kind: 'create', key: string, source: CreateSource }
  | { kind: 'check', key: string, sourceId: string, version: number }
  | { kind: 'upload', key: string, sourceId: string, fileId: string, file: DraftInput['files'][number] }
const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const sourceId = id(10)
const createKey = id(20)
const keys = [createKey, id(21), id(22), id(23)]
const draft: DraftInput = {
  draftId: id(1), expectedVersion: 0, text: '', external: [],
  files: ['a', 'b', 'a'].map((digest, i) => ({
    localFileId: id(30 + i), name: '同名原件.bin', mediaType: 'application/octet-stream',
    bytes: 3, sha256: digest.repeat(64),
  })),
}
const create: Expected = { kind: 'create', key: createKey, source: { kind: 'managed', files: draft.files } }
const check: Expected = { kind: 'check', key: createKey, sourceId, version: 1 }
const received = { kind: 'received', refs: [{ sourceId, version: 1 }] }

function upload(index: number): Expected {
  return { kind: 'upload', key: keys[index + 1]!, sourceId, fileId: id(40 + index), file: draft.files[index]! }
}

// The server can return slots in a different order, even when names and digests coincide.
function receipt(...verified: number[]): SourceReceipt {
  const files: SourceReceipt['files'] = draft.files.map(({ localFileId }, index) => ({
    localFileId, fileId: id(40 + index), state: verified.includes(index) ? 'verified' : 'pending',
  }))
  return { sourceId, version: 1, files: files.reverse() }
}

function request(journal: Journal, checked: string[], expected: Expected) {
  const step = nextStep(journal, checked)
  expect(step).toMatchObject(expected)
  if (step.kind === 'create' && expected.kind === 'create') expect(step.source).toEqual(expected.source)
  if (step.kind === 'upload' && expected.kind === 'upload') expect(step.file).toEqual(expected.file)
  if (step.kind === 'received') throw new Error('Expected a request')
  return step
}

function accept(journal: Journal, step: Request, raw: SourceReceipt) {
  const before = structuredClone(journal)
  const next = acceptReceipt(journal, step, raw)
  expect(journal).toEqual(before)
  expect(next).not.toBe(journal)
  return next
}

test('three reconnects replay a lost POST, reconcile a lost PUT and retry only an uncommitted PUT', () => {
  let journal = startReplay(draft, keys)
  request(journal, [], create)
  expect(savedSourceState(journal)).toEqual({ state: 'local' })

  // No persisted source ID. Repeating the POST uses the exact same key and manifest.
  journal = structuredClone(journal)
  journal = accept(journal, request(journal, [], create), receipt())
  expect(savedSourceState(journal)).toEqual({ state: 'failed', code: 'TRANSFER_INCOMPLETE', localCopy: true })
  journal = accept(journal, request(journal, [], check), receipt())
  request(journal, [createKey], upload(0))

  // The first PUT committed, but its response never reached the journal.
  journal = structuredClone(journal)
  journal = accept(journal, request(journal, [], check), receipt(0))
  const lostUpload = request(journal, [createKey], upload(1))

  // The second PUT was interrupted before verification. Slot 2 duplicates slot 0's digest.
  journal = structuredClone(journal)
  journal = accept(journal, request(journal, [], check), receipt(0))
  expect(() => acceptReceipt(journal, lostUpload, receipt(0, 1))).toThrow()
  journal = accept(journal, request(journal, [createKey], upload(1)), receipt(0, 1))
  journal = accept(journal, request(journal, [createKey], upload(2)), receipt(0, 1, 2))
  expect(nextStep(journal, [createKey])).toEqual(received)
  request(structuredClone(journal), [], check)
})

test('preserves text, ordered files and separate external locations, reserving all source keys first', () => {
  const input: DraftInput = {
    ...draft, text: '  🧪 模拟测量\r\n−1.2 V\n',
    external: [
      { kind: 'external', locator: '模拟设备/1', details: { filename: '原始谱图' } },
      { kind: 'external', locator: '模拟设备/2', title: '对照' },
    ],
  }
  const sources: CreateSource[] = [
    { kind: 'text', text: input.text }, { kind: 'managed', files: input.files }, ...input.external,
  ]
  const createKeys = [id(19), createKey, id(24), id(25)]
  let journal = startReplay(input, [...createKeys, ...keys.slice(1)])
  const checked: string[] = []
  const refs: { sourceId: string, version: number }[] = []
  for (const [i, source] of sources.entries()) {
    const key = createKeys[i]!
    const ref = { sourceId: id(9 + i), version: 1 }
    const raw = source.kind === 'managed' ? receipt() : { ...ref, files: [] }
    journal = accept(journal, request(journal, checked, { kind: 'create', key, source }), raw)
    journal = accept(journal, request(journal, checked, { kind: 'check', key, ...ref }), raw)
    checked.push(key)
    if (i < 2) expect(savedSourceState(journal)).toEqual({ state: 'partial', pendingCount: 3 })
    if (source.kind === 'managed') {
      for (const index of [0, 1, 2]) {
        journal = accept(journal, request(journal, checked, upload(index)), receipt(...[0, 1, 2].slice(0, index + 1)))
        expect(savedSourceState(journal)).toEqual(index < 2
          ? { state: 'partial', pendingCount: 2 - index }
          : { state: 'failed', code: 'TRANSFER_INCOMPLETE', localCopy: true })
      }
    }
    refs.push(ref)
  }
  expect(savedSourceState(journal)).toEqual({ state: 'failed', code: 'REFERENCE_REQUIRED', localCopy: true })
  expect(nextStep(journal, checked)).toEqual({ kind: 'received', refs })
  request(structuredClone(journal), [], { kind: 'check', key: id(19), ...refs[0]! })
})

test('refuses malformed, incomplete or ambiguous reservations without consuming the create key', () => {
  const journal = startReplay(draft, keys)
  const step = request(journal, [], create)
  const raw = receipt()
  const [a, b, c] = raw.files
  for (const forged of [
    null, { ...raw, version: 2 }, { ...raw, sourceId: 'bad-id' }, { ...raw, unexpected: true },
    { ...raw, files: [a, b] }, { ...raw, files: [a, b, b] },
    { ...raw, files: [a, b, { ...c, fileId: a!.fileId }] },
    { ...raw, files: [a, b, { ...c, localFileId: id(81) }] },
    { ...raw, files: [a, b, { ...c, state: 'accepted' }] },
    { ...raw, files: [...raw.files, { ...c, localFileId: id(82), fileId: id(83) }] },
  ]) {
    expect(() => acceptReceipt(journal, step, forged)).toThrow()
    request(journal, [], create)
  }
})

test('checks source, version, slot mappings and the targeted PUT even on otherwise valid receipts', () => {
  const initial = startReplay(draft, keys)
  const journal = accept(initial, request(initial, [], create), receipt())
  const probe = request(journal, [], check)
  const put = request(journal, [createKey], upload(0))
  const raw = receipt(0)
  for (const forged of [
    { ...raw, sourceId: id(77) }, { ...raw, version: 2 },
    { ...raw, files: raw.files.map((f, i) => ({ ...f, fileId: id(40 + i) })) },
    { ...raw, files: raw.files.map((f, i) => i ? f : { ...f, localFileId: id(78) }) },
  ]) {
    for (const step of [probe, put]) expect(() => acceptReceipt(journal, step, forged)).toThrow()
  }
  expect(() => acceptReceipt(journal, put, receipt(1, 2))).toThrow()
  request(journal, [createKey], upload(0))
})

test('rejects late create and upload callbacks and never rolls verified originals back to pending', () => {
  const initial = startReplay(draft, keys)
  const post = request(initial, [], create)
  const reserved = accept(initial, post, receipt())
  const first = request(reserved, [createKey], upload(0))
  const journal = accept(reserved, first, receipt(0))
  const second = request(journal, [createKey], upload(1))
  const probe = request(journal, [], check)
  expect(() => acceptReceipt(journal, post, receipt(0))).toThrow()
  expect(() => acceptReceipt(journal, first, receipt(0))).toThrow()
  expect(() => acceptReceipt(journal, first, receipt(0, 1, 2))).toThrow()
  expect(() => acceptReceipt(journal, probe, receipt())).toThrow()
  expect(() => acceptReceipt(journal, second, receipt(1))).toThrow()
  request(journal, [createKey], upload(1))
})

test('rejects missing, surplus, reused or malformed operation keys and duplicate local slot IDs', () => {
  for (const invalid of [keys.slice(1), [...keys, id(99)], [createKey, ...keys.slice(0, 3)], [...keys.slice(0, 3), 'x']]) {
    expect(() => startReplay(draft, invalid)).toThrow()
  }
  expect(() => startReplay({ ...draft, files: [draft.files[0]!, draft.files[0]!] }, keys.slice(0, 3))).toThrow()
})
