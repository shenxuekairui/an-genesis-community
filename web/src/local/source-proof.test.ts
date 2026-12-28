import { expect, test } from 'vitest'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { exampleSources } from '../../../contracts/examples.ts'
import { acceptReceipt, nextStep, replayKeyCount, startReplay, verifySource } from './source-replay.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const base = { sourceId: id(1), version: 1, files: [] }
const metadata = { parentVersion: null, createdAt: '2026-12-24T00:00:00.000Z', note: null }
const invalid = /^INVALID_SOURCE_RECEIPT$/
const text = '  合成读数 🧪\n0.20 mV  '

function reserve(input: Pick<DraftInput, 'text' | 'files' | 'external'>) {
  const draft = { ...input, draftId: id(2), expectedVersion: 0 }
  return startReplay(draft, Array.from({ length: replayKeyCount(draft) }, (_, i) => id(20 + i)))
}

function managed() {
  const file = exampleSources.find(item => item.kind === 'managed')!.files[0]!
  const files = [file, { ...file, localFileId: id(4), sha256: 'a'.repeat(64) }]
  const first = { localFileId: file.localFileId, fileId: id(5), state: 'verified' as const }
  const second = { localFileId: id(4), fileId: id(6), state: 'pending' as const }
  let journal = reserve({ text, files, external: [] })
  const createText = nextStep(journal, [])
  if (createText.kind !== 'create') throw new Error('Expected text')
  journal = acceptReceipt(journal, createText, base)
  const createFiles = nextStep(journal, journal.keys.slice(0, 1))
  if (createFiles.kind !== 'create') throw new Error('Expected files')
  const receipt = { sourceId: id(7), version: 1, files: [second, first] }
  journal = acceptReceipt(journal, createFiles, receipt)
  const detail = { ...metadata, ...receipt, files: [first, second], source: { kind: 'managed', files } }
  return { journal, detail, first, second, file }
}

test('same ID and empty slot receipt do not prove the exact original text', () => {
  const pending = reserve({ text, files: [], external: [] })
  const step = nextStep(pending, [])
  if (step.kind !== 'create') throw new Error('Expected text')
  const journal = acceptReceipt(pending, step, base)
  const detail = { ...base, ...metadata, source: { kind: 'text', text } }
  expect(verifySource(journal, 0, detail)).toBeUndefined()
  for (const source of [
    { kind: 'text', text: '另一份合成文字' }, { kind: 'text', text: text.trim() },
    { ...detail.source, title: '其他标题' }, { kind: 'external', locator: 'demo/file' },
  ]) expect(() => verifySource(journal, 0, { ...detail, source })).toThrow(invalid)
})

test('requires a saved receipt and a structurally valid detail for that exact source version', () => {
  const pending = reserve({ text, files: [], external: [] })
  const step = nextStep(pending, [])
  if (step.kind !== 'create') throw new Error('Expected text')
  const detail = { ...base, ...metadata, source: step.source }
  expect(() => verifySource(pending, 0, detail)).toThrow(invalid)
  const journal = acceptReceipt(pending, step, base)
  for (const index of [-1, 0.5, 1]) expect(() => verifySource(journal, index, detail)).toThrow(invalid)
  for (const bad of [
    null, base, { ...detail, sourceId: id(8) }, { ...detail, version: 2, parentVersion: 1 },
    { ...detail, parentVersion: 1 }, { ...detail, createdAt: 'invalid' }, { ...detail, unknown: 1 },
  ]) expect(() => verifySource(journal, 0, bad)).toThrow(invalid)
})

test('an external location must match its exact path, device, title and details', () => {
  const source = { kind: 'external' as const, locator: '  合成/run 1/fid ', title: '谱图', device: '工作站',
    details: { note: '合成记录', filename: 'fid', checkedAt: '2026-12-24T00:00:00Z' } }
  const pending = reserve({ text: '  ', files: [], external: [source] })
  const step = nextStep(pending, [])
  if (step.kind !== 'create') throw new Error('Expected external location')
  const journal = acceptReceipt(pending, step, base)
  const detail = { ...base, ...metadata, source }
  expect(verifySource(journal, 0, structuredClone(detail))).toBeUndefined()
  for (const change of [
    { locator: source.locator.trim() }, { device: '其他设备' }, { title: '错标题' },
    { details: { ...source.details, note: '错备注' } }, { details: { note: source.details.note } },
  ]) expect(() => verifySource(journal, 0, { ...detail, source: { ...source, ...change } })).toThrow(invalid)
})

test('matches two same-name slots by local ID despite reversed receipt order, without updating state', () => {
  const { journal, detail } = managed()
  const before = structuredClone({ journal, detail })
  expect(verifySource(journal, 1, detail)).toBeUndefined()
  expect({ journal, detail }).toEqual(before)
  expect(() => verifySource(journal, 0, detail)).toThrow(invalid)
})

test('checks every file identity and state against the receipt, including a pending slot', () => {
  const { journal, detail, first, second } = managed()
  for (const files of [
    [first], [first, first], [second, first], [first, { ...second, fileId: id(8) }],
    [{ ...first, fileId: second.fileId }, { ...second, fileId: first.fileId }],
    [{ ...first, state: 'pending' }, second], [first, { ...second, state: 'verified' }],
  ]) expect(() => verifySource(journal, 1, { ...detail, files })).toThrow(invalid)
})

test('matching slot IDs cannot mask a changed managed manifest or a reordered original', () => {
  const { journal, detail, first, second, file } = managed()
  const other = detail.source.files[1]!
  for (const change of [
    { name: 'other.txt' }, { mediaType: 'image/jpeg' }, { bytes: file.bytes + 1 }, { sha256: other.sha256 },
  ]) {
    const source = { ...detail.source, files: [{ ...file, ...change }, other] }
    expect(() => verifySource(journal, 1, { ...detail, source })).toThrow(invalid)
  }
  const source = { ...detail.source, files: [other, file] }
  expect(() => verifySource(journal, 1, { ...detail, source, files: [second, first] })).toThrow(invalid)
})
