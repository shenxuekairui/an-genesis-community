import { expect, test, vi } from 'vitest'
import { exampleSession as session } from '../../../contracts/examples.ts'
import { buildDraftInputFromPayload } from '../features/capture/draft-mapper.ts'
import { buildSubmissionPayload, createFileItem, reorderItems, type CaptureDraftState } from '../views/capture/index.ts'
import { splitCaptureTime } from '../views/capture/capture-time.ts'
import { directoryPath, rememberPath } from '../views/capture/directory-entry.ts'
import { prepareOriginals } from '../local/originals.ts'
import { checkpointReplay, nextStep, replayKeyCount, restoreReplay, startReplay } from '../local/source-replay.ts'
import { openWebCapture } from './web-capture.tsx'

const uuid = () => crypto.randomUUID()
const owner = { userId: session.userId, spaceId: session.spaceId, instanceId: 'synthetic', generation: uuid() }
const draftId = uuid()
const firstTime = '2026-12-27T23:59:59.123456700+08:00'
const nextTime = '2026-12-28T00:01:00-03:30'

function photo(path: string, content: string, time?: string) {
  const file = new File([content], '站点.jpg', { type: 'image/jpeg', lastModified: 1740000000000 })
  rememberPath(file, path)
  const item = createFileItem(file, 'file', session)
  if (time) item.captureTime = splitCaptureTime(time)
  return item
}

test('offline Web reopen, time edit, reordering and K2 retry preserve exact times, paths and bytes per photo', async () => {
  type Store = Parameters<typeof openWebCapture>[0]
  let stored: Awaited<ReturnType<Store['load']>> = null
  // Substitute only persistent storage. Run the actual byte checks and replay journal.
  const db: Pick<Store, 'active' | 'save' | 'load'> = {
    active: async () => owner,
    load: async () => stored,
    save: async (_owner, draft, slots, max, signal) => {
      const { input, blobs } = await prepareOriginals(draft, slots, max, signal ?? new AbortController().signal)
      const state = { state: 'local' as const }
      const version = input.expectedVersion + 1
      const journal = startReplay(input, Array.from({ length: replayKeyCount(input) }, uuid))
      const checkpoint = await checkpointReplay({ ...owner, draftId, version }, journal)
      stored = { input, blobs, version, state, recordKey: uuid(), checkpoint }
      return { draftId, version, state }
    },
  }
  const open = () => openWebCapture(db as Store, owner, session, draftId, new AbortController().signal)
  async function save(editor: Awaited<ReturnType<typeof open>>, state: CaptureDraftState, expectedVersion: number) {
    const built = await buildDraftInputFromPayload({ draftId, expectedVersion,
      payload: buildSubmissionPayload(state, session), limits: session })
    if (!built.ok) throw new Error(built.message)
    const signal = new AbortController().signal
    await editor.onPrepareDraftFiles(draftId, built.preparedFiles, signal)
    expect((await editor.draftPort.save(built.draftInput, signal)).version).toBe(expectedVersion + 1)
    return built.draftInput.files
  }

  const original = await save(await open(), { text: '', items: [
    photo('站点/甲/站点.jpg', 'A', firstTime), photo('站点/乙/站点.jpg', 'B', '2026-12-27T16:00:00Z'),
    photo('站点/丙/站点.jpg', 'C'),
  ] }, 0)
  const reopened = await open()
  const draft = reopened.initialDraft!
  const photos = draft.items
  const second = photos[1]!
  if (second.kind !== 'file') throw new Error('EXPECTED_ORIGINAL')
  expect(second.captureTime).toEqual({ local: '2026-12-27T16:00:00', offset: 'Z', fraction: '' })
  const edited = { ...second, captureTime: splitCaptureTime(nextTime) }
  const changed = { text: '', items: reorderItems([photos[0]!, edited, photos[2]!], 1, 0) }
  const saved = await save(reopened, changed, 1)
  expect(saved.map(f => [f.relativePath, f.sha256, f.capturedAt])).toEqual([
    ['站点/乙/站点.jpg', original[1]!.sha256, nextTime],
    ['站点/甲/站点.jpg', original[0]!.sha256, firstTime],
    ['站点/丙/站点.jpg', original[2]!.sha256, undefined],
  ])
  expect(saved[2]).not.toHaveProperty('capturedAt')
  const again = (await open()).initialDraft!
  expect(again.items.map(i => i.kind === 'file' && directoryPath(i.file))).toEqual(saved.map(f => f.relativePath))
  expect(buildSubmissionPayload(again).managedFiles.map(f => f.capturedAt)).toEqual([nextTime, firstTime, undefined])
  const checkpoint = (await db.load(owner, draftId))!.checkpoint
  const replay = () => restoreReplay({ ...owner, draftId, version: 2 }, checkpoint).then(journal => nextStep(journal, []))
  const attempt = await replay()
  expect(attempt).toMatchObject({ kind: 'create', source: { kind: 'managed', files: saved } })
  expect(await replay()).toEqual(attempt)
})

test('invalid or incomplete times are diagnosed before hashing, even on programmatic save', async () => {
  const item = photo('站点/甲/站点.jpg', 'A')
  const bytes = vi.spyOn(item.file, 'slice')
  for (const bad of ['2026-02-29T10:00:00Z', '2026-01-01T10:00:00+24:00', '2026-12-27T00:00:00']) {
    const payload = buildSubmissionPayload({ text: '', items: [item] })
    payload.managedFiles[0]!.capturedAt = bad
    expect(await buildDraftInputFromPayload({ draftId, expectedVersion: 0, payload, limits: session }))
      .toMatchObject({ ok: false, code: 'INVALID_INPUT', message: expect.stringContaining('采集时间') })
  }
  expect(bytes).not.toHaveBeenCalled()
})
