import { expect, test, vi } from 'vitest'
import { exampleSession as session } from '../../../contracts/examples.ts'
import { buildDraftInputFromPayload } from '../features/capture/draft-mapper.ts'
import { buildSubmissionPayload, createFileItem, type CaptureDraftState } from '../views/capture/index.ts'
import { directoryPath, rememberDirectory, rememberPath } from '../views/capture/directory-entry.ts'
import { prepareOriginals } from '../local/originals.ts'
import { checkpointReplay, nextStep, replayKeyCount, startReplay } from '../local/source-replay.ts'
import { isDraft } from './draft-validation.ts'
import { openWebCapture } from './web-capture.tsx'

const uuid = () => crypto.randomUUID()
const signal = () => new AbortController().signal
const draftId = uuid()
const { userId, spaceId } = session
const owner = { userId, spaceId, instanceId: 'synthetic', generation: uuid() }
const pickerFile = (path: string, bytes = '合成原件') =>
  Object.defineProperty(new File([bytes], path.split('/').at(-1)!), 'webkitRelativePath', { value: path })
const draft = (...files: File[]): CaptureDraftState =>
  ({ text: '', items: files.map(file => createFileItem(file, 'file', session)) })

function build(state: CaptureDraftState, expectedVersion = 0) {
  return buildDraftInputFromPayload({ draftId, expectedVersion, payload: buildSubmissionPayload(state), limits: session })
}

function host() {
  type Store = Parameters<typeof openWebCapture>[0]
  let stored: Awaited<ReturnType<Store['load']>> = null
  const save = vi.fn<Store['save']>(async (_owner, draft, slots, max, abort = signal()) => {
    const { input, blobs } = await prepareOriginals(draft, slots, max, abort)
    const version = input.expectedVersion + 1
    const journal = startReplay(input, Array.from({ length: replayKeyCount(input) }, uuid))
    const checkpoint = await checkpointReplay({ ...owner, draftId, version }, journal)
    const state = { state: 'local' as const }
    stored = { input, blobs, version, state, recordKey: uuid(), checkpoint }
    return { draftId, version, state }
  })
  const db: Pick<Store, 'save' | 'active' | 'load'> = { save, active: async () => owner, load: async () => stored }
  const open = () => openWebCapture(db as Store, owner, session, draftId, signal())
  return { open, save }
}

test('an unmarked drop keeps legacy same-name files flat and never consults browser path metadata', async () => {
  const lookup = vi.fn(() => '忽略/fid')
  const file = Object.defineProperty(new File(['A'], 'fid'), 'webkitRelativePath', { get: lookup })
  const result = await build(draft(file, pickerFile('忽略/fid')))
  if (!result.ok) throw new Error(result.message)
  expect(result.draftInput.files).toHaveLength(2)
  expect(result.draftInput.files.every(entry => !('relativePath' in entry))).toBe(true)
  expect(isDraft(result.draftInput)).toBe(true)
  expect(lookup).not.toHaveBeenCalled()
})

test('selected subdirectories survive Web save, K2 creation, reopening, reordering and another save', async () => {
  const paths = ['合成/甲/fid', '合成/乙/fid']
  const picks = paths.map((path, i) => pickerFile(path, String(i)))
  expect(rememberDirectory(picks)).toBe(true)
  const result = await build(draft(...picks))
  if (!result.ok) throw new Error(result.message)
  const { draftInput, preparedFiles } = result
  expect(draftInput.files.map(f => f.relativePath)).toEqual(paths)
  const journal = startReplay(draftInput, Array.from({ length: replayKeyCount(draftInput) }, uuid))
  expect(nextStep(journal, [])).toMatchObject({ kind: 'create', source: { kind: 'managed', files: draftInput.files } })

  const { open, save } = host()
  const editor = await open()
  const first = signal()
  await editor.onPrepareDraftFiles(draftId, preparedFiles, first)
  expect((await editor.draftPort.save(draftInput, first)).version).toBe(1)
  const reopened = await open()
  const items = reopened.initialDraft!.items
  expect(items.map(item => item.kind === 'file' && directoryPath(item.file))).toEqual(paths)
  expect(items[0]?.kind === 'file' && items[0].file).not.toBe(picks[0])
  const edit = await build({ text: '合成补记', items: items.toReversed() }, 1)
  if (!edit.ok) throw new Error(edit.message)
  const second = signal()
  await reopened.onPrepareDraftFiles(draftId, edit.preparedFiles, second)
  expect((await reopened.draftPort.save(edit.draftInput, second)).version).toBe(2)
  const files = save.mock.calls[1]![1].files
  expect(files.map(f => [f.relativePath, f.sha256])).toEqual(draftInput.files.toReversed().map(f => [f.relativePath, f.sha256]))
})

test('rejects mixed, case-folded duplicate and file-versus-folder collisions across separate selections', async () => {
  const file = new File(['A'], 'fid')
  rememberPath(file, '合成/甲/fid')
  const mixed = await build(draft(file, new File(['B'], 'flat')))
  expect(mixed).toMatchObject({ ok: false, code: 'INVALID_INPUT', message: expect.stringContaining('不能与单独添加') })
  for (const path of ['合成/甲/FID', '合成/甲/fid/child']) {
    const other = pickerFile(path)
    expect(rememberDirectory([other])).toBe(true)
    const result = await build(draft(file, other))
    expect(result).toMatchObject({ ok: false, code: 'INVALID_INPUT', message: expect.stringContaining('重名') })
  }
  const valid = await build(draft(file))
  if (!valid.ok) throw new Error(valid.message)
  const entry = valid.draftInput.files[0]!
  const flat = { ...entry, localFileId: uuid() }
  delete flat.relativePath
  expect(isDraft({ ...valid.draftInput, files: [entry, flat] })).toBe(false)
  expect(isDraft({ ...valid.draftInput, files: [entry, { ...entry, localFileId: uuid() }] })).toBe(false)
  expect(isDraft({ ...valid.draftInput, files: [{ ...entry, relativePath: '../fid' }] })).toBe(false)
})

test('the prepared Web slots reject added, removed or swapped paths even with identical filenames and bytes', async () => {
  const { open, save } = host()
  const editor = await open()
  for (const marked of [false, true]) {
    const files = ['合成/甲/fid', '合成/乙/fid'].map(path => pickerFile(path))
    if (marked) expect(rememberDirectory(files)).toBe(true)
    const result = await build(draft(...files))
    if (!result.ok) throw new Error(result.message)
    for (const replace of marked ? [false, true] : [true]) {
      const input = structuredClone(result.draftInput)
      input.files.forEach((entry, i) => {
        if (replace) entry.relativePath = files[1 - i]!.webkitRelativePath
        else delete entry.relativePath
      })
      expect(isDraft(input)).toBe(true)
      const attempt = signal()
      await editor.onPrepareDraftFiles(draftId, result.preparedFiles, attempt)
      await expect(editor.draftPort.save(input, attempt)).rejects.toThrow('INVALID_SLOT_SET')
    }
  }
  expect(save).not.toHaveBeenCalled()
})
