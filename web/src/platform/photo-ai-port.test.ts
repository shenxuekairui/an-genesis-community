import { expect, test, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { SourceReceipt } from '../../../contracts/core.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import type { PhotoAiRequest, PhotoChoice } from './photo-ai-types.ts'
import { createPhotoAiPort } from './photo-ai-port.ts'

const modelId = 'deepseek-flash'
const signal = new AbortController().signal
const edited = { body: '人工标题', sections: { procedure: '观察', observation: '浅蓝' },
  transcript: '合成图片', warnings: [] }

function fixture() {
  const generation = randomUUID()
  const expire = vi.fn()
  const sourceId = randomUUID(), jobId = randomUUID(), previewId = randomUUID()
  const photos: PhotoChoice[] = [0, 1, 2].map(i => ({
    id: randomUUID(), url: 'blob:test/' + i, file: new File(['abc'], 'page.png', { type: 'image/png' }),
  }))
  const local = photos.map((photo, index) => ({ localFileId: randomUUID(), name: photo.file.name, bytes: 3,
    mediaType: 'image/png', sha256: String(index).repeat(64) }))
  const receipt = { recordId: randomUUID(), revisionId: randomUUID(), version: 1 }
  const calls: PhotoAiRequest[] = []
  const select = (name: PhotoAiRequest['action']) => calls.filter(a => a.action === name)
  const config = { enabled: false, service: 'DeepSeek', revision: 1, badScope: false, wrongHistory: false,
    loseRecord: false, rejectSession: false, wrongSlot: false, wrongPreview: false, queued: false,
    start: () => {}, loseUpload: false, textModelId: null as string | null, text: true }
  const pref = () => ({ version: config.revision, home: 'library', aiEnabled: config.enabled,
    pins: [], visionModelId: config.enabled ? modelId : null, textModelId: config.textModelId })
  let slots: SourceReceipt['files'] = []
  const source = () => ({ sourceId, version: 1, files: slots })
  let scope: PreviewRequest
  let content = {}
  const send = (o: unknown, status = 200) => ({ status, body: JSON.stringify(o) })
  async function request(req: PhotoAiRequest) {
    calls.push(req)
    if (config.rejectSession) return send({}, 401)
    const data = req.body ? JSON.parse(req.body) : undefined
    const job = { jobId, modelId, failure: null, elapsedMs: 30, status: config.queued ? 'queued' : 'succeeded' }
    switch (req.action) {
      case 'models':
        return send({ items: [{ modelId, name: modelId, service: config.service, text: config.text, vision: true }] })
      case 'preferences': return send(pref())
      case 'configure':
        if (Object.hasOwn(data, 'textModelId')) config.textModelId = data.textModelId
        config.enabled = data.aiEnabled
        config.revision++
        return send(pref())
      case 'source':
        slots = data.files.map(({ localFileId }: { localFileId: string }) =>
          ({ localFileId, fileId: randomUUID(), state: 'pending' }))
        return send(source(), 201)
      case 'receipt': return send(config.wrongSlot ? { ...source(), files: [...slots].reverse() } : source())
      case 'upload': {
        const slot = slots.find(s => s.fileId === req.id)!
        slot.state = 'verified'
        if (config.loseUpload) throw new Error('failed')
        return send(source())
      }
      case 'preview':
        scope = data
        return send({ modelId, previewId, scopeDigest: 'a'.repeat(64),
          renderedInputs: { context: config.wrongPreview ? 'other' : '',
            items: slots.map(() => ({ kind: 'image', pngBase64: 'iVBORw0KGgo=' })) },
          expiresAt: new Date(Date.now() + 60000).toISOString() })
      case 'start':
        config.start()
        return send(job, 202)
      case 'job': return send(job)
      case 'cancel': return send({ ...job, status: 'cancelled' })
      case 'suggestions': return send({ transcript: '合成图片', suggestions: [{
        id: randomUUID(), sourceRefs: [{ ...scope.sourceRefs[0],
          sourceId: config.badScope ? randomUUID() : sourceId }],
        role: 'observation', value: '浅蓝', reason: '颜色', uncertain: false,
      }] })
      case 'record':
        content = data
        if (config.loseRecord) throw new Error('interrupted')
        return send(receipt, 201)
      case 'history':
        return send({ items: [{ action: 'create', authorId: randomUUID(), revisionId: receipt.revisionId,
          createdAt: '', reason: null, undoes: null, restores: null, evidence: [], version: 1,
          snapshot: { ...content, ...receipt, ...(config.wrongHistory ? { body: 'other' } : {}),
            occurred: { localDate: null, precision: 'unknown' }, createdAt: '', modifiedAt: '', events: [],
            filing: 'unfiled', relatedIds: [], mergedIds: [], mergedInto: null },
        }] })
    }
  }
  const port = createPhotoAiPort({ generation, resolve: photo => local[photos.indexOf(photo)]!, request, expire })
  const selected = [photos[2]!, photos[0]!]
  async function ready() {
    config.enabled = true
    const p = await port.prepare(selected, signal)
    await port.analyze(p, signal)
    return p
  }
  return { port, calls, select, generation, expire, selected, config, local, receipt, ready }
}

test('explicit vision setting, scoped ordered originals, single confirmed model call, then reviewed draft', async () => {
  const { port, config, calls, select, selected, local, generation, receipt } = fixture()
  expect(await port.settings(signal)).toEqual({ enabled: false })
  await expect(port.prepare(selected, signal)).rejects.toThrow('AI_DISABLED')
  expect(select('source')).toHaveLength(0)
  await port.configure(true, signal)
  expect(JSON.parse(select('configure')[0]!.body!)).toEqual({ visionModelId: modelId, aiEnabled: true, baseVersion: 1 })
  const p = await port.prepare(selected, signal)
  expect(JSON.parse(select('source')[0]!.body!)).toEqual({ kind: 'managed', files: [local[2], local[0]] })
  expect(select('upload').map(a => a.file?.sha256)).toEqual(['2'.repeat(64), '0'.repeat(64)])
  expect(p.request.sourceRefs.map(s => s.locator)).toEqual([{ kind: 'page', page: 1 }, { kind: 'page', page: 2 }])
  expect(select('start')).toHaveLength(0)
  await expect(port.save(p, edited, signal)).rejects.toThrow('INVALID_INPUT')
  const report = await port.analyze(p, signal)
  expect(report.transcript).toEqual('合成图片')
  await expect(port.analyze(p, signal)).rejects.toThrow('PREVIEW_EXPIRED')
  expect(select('start')).toHaveLength(1)
  expect(select('record')).toHaveLength(0)
  await expect(port.save(p, { ...edited, body: '测'.repeat(22000) }, signal)).rejects.toThrow('INVALID_INPUT')
  expect(select('record')).toHaveLength(0)
  expect(await port.save(p, edited, signal)).toEqual(receipt)
  expect(JSON.parse(select('record')[0]!.body!)).toEqual({ kind: 'experiment', execution: 'draft',
    body: edited.body, sections: edited.sections, sourceRefs: p.request.sourceRefs })
  expect(calls.every(c => c.generation === generation)).toBe(true)
  await port.configure(false, signal)
  expect(config.enabled).toBe(false)
})

test('re-enabling vision clears an unavailable text model only with explicit consent', async () => {
  const { port, config, select } = fixture()
  config.textModelId = 'retired-model'
  expect(await port.settings(signal)).toEqual({ enabled: false, clearTextModel: true })
  await expect(port.configure(true, signal)).rejects.toThrow('INVALID_INPUT')
  expect(select('configure')).toHaveLength(0)
  await port.configure(true, signal, true)
  expect(JSON.parse(select('configure')[0]!.body!)).toEqual({
    baseVersion: 1, aiEnabled: true, visionModelId: modelId, textModelId: null,
  })
  expect(await port.settings(signal)).toEqual({ enabled: true })
})

test('recheck text capability on consent and retain a newly supported text selection', async () => {
  const { port, config, select } = fixture()
  config.textModelId = modelId
  config.text = false
  expect(await port.settings(signal)).toEqual({ enabled: false, clearTextModel: true })
  config.text = true
  await port.configure(true, signal, true)
  expect(JSON.parse(select('configure')[0]!.body!)).not.toHaveProperty('textModelId')
  expect(config.textModelId).toBe(modelId)
  config.text = false
  await port.configure(false, signal, true)
  expect(JSON.parse(select('configure')[1]!.body!)).toEqual({ baseVersion: 2, aiEnabled: false })
  expect(config.textModelId).toBe(modelId)
})

test('one consent cannot erase a different stale model selected in another session', async () => {
  const { port, config, select } = fixture()
  config.textModelId = 'old'
  await port.settings(signal)
  config.textModelId = 'another'
  config.revision++
  await expect(port.configure(true, signal, true)).rejects.toThrow('INVALID_INPUT')
  expect(select('configure')).toHaveLength(0)
})

test('no fallback to other service, duplicate photo, reordered slots, added context or unrelated suggestion', async () => {
  const { port, selected, config, select } = fixture()
  config.service = 'Other'
  await expect(port.configure(true, signal)).rejects.toThrow('MODEL_UNAVAILABLE')
  config.enabled = true
  config.service = 'DeepSeek'
  await expect(port.prepare([selected[0]!, selected[0]!], signal)).rejects.toThrow('INVALID_INPUT')
  config.wrongSlot = true
  await expect(port.prepare(selected, signal)).rejects.toThrow('INVALID_RESPONSE')
  expect(select('upload')).toHaveLength(0)
  config.wrongSlot = false
  config.wrongPreview = true
  await expect(port.prepare(selected, signal)).rejects.toThrow('INVALID_RESPONSE')
  config.wrongPreview = false
  config.badScope = true
  const p = await port.prepare(selected, signal)
  await expect(port.analyze(p, signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.save(p, edited, signal)).rejects.toThrow('INVALID_INPUT')
  expect(select('record')).toHaveLength(0)
})

test('changed preview or account denial cannot launch a job', async () => {
  const { config, port, selected, select, expire } = fixture()
  config.enabled = true
  const p = await port.prepare(selected, signal)
  p.preview.scopeDigest = 'b'.repeat(64)
  await expect(port.analyze(p, signal)).rejects.toThrow('PREVIEW_EXPIRED')
  config.rejectSession = true
  await expect(port.settings(signal)).rejects.toThrow('SESSION_EXPIRED')
  config.rejectSession = false
  await expect(port.settings(signal)).rejects.toThrow('SESSION_EXPIRED')
  expect(expire).toHaveBeenCalledTimes(1)
  expect(select('start')).toHaveLength(0)
})

test('cancel before the start receipt cancels the late job, with no new request or adoption', async () => {
  const { config, port, selected, select } = fixture()
  const abort = new AbortController()
  config.enabled = config.queued = true
  config.start = () => abort.abort()
  const p = await port.prepare(selected, signal)
  await expect(port.analyze(p, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(select('cancel')[0]?.id).toBeDefined()
  expect(select('cancel')).toHaveLength(1)
  expect(select('suggestions')).toHaveLength(0)
  expect(select('record')).toHaveLength(0)
})

test('reconcile a lost PUT, reuse record key after interrupted save and check history before success', async () => {
  const { port, selected, config, select, ready, receipt } = fixture()
  config.enabled = config.loseUpload = true
  await expect(port.prepare(selected, signal)).rejects.toThrow('NETWORK')
  config.loseUpload = false
  const p = await ready()
  expect(select('source')).toHaveLength(1)
  expect(select('upload')).toHaveLength(2)
  config.loseRecord = true
  await expect(port.save(p, edited, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  await expect(port.save(p, { ...edited, body: '修改' }, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  config.loseRecord = false
  config.wrongHistory = true
  await expect(port.save(p, edited, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  config.wrongHistory = false
  expect(await port.save(p, edited, signal)).toEqual(receipt)
  expect(select('record')).toHaveLength(2)
  expect(select('record')[1]).toEqual(select('record')[0])
  expect(select('start')).toHaveLength(1)
})


test('a queued job is read by ID and does not repeat submission', async () => {
  vi.useFakeTimers()
  try {
    const { port, config, selected, select } = fixture()
    config.enabled = config.queued = true
    const p = await port.prepare(selected, signal)
    const reading = port.analyze(p, signal)
    await vi.advanceTimersByTimeAsync(601)
    expect(select('job')).toHaveLength(1)
    config.queued = false
    await vi.advanceTimersByTimeAsync(601)
    await expect(reading).resolves.toMatchObject({ transcript: '合成图片' })
    expect(select('job').map(row => row.id)).toEqual([select('suggestions')[0]!.id, select('suggestions')[0]!.id])
    expect(select('start')).toHaveLength(1)
    expect(select('cancel')).toHaveLength(0)
  } finally { vi.useRealTimers() }
})

test('only the most recent preview can be confirmed and no job is sent past its deadline', async () => {
  vi.useFakeTimers()
  try {
    const { port, config, selected, select } = fixture()
    config.enabled = true
    const old = await port.prepare(selected, signal)
    const current = await port.prepare(selected, signal)
    await expect(port.analyze(old, signal)).rejects.toThrow('PREVIEW_EXPIRED')
    vi.advanceTimersByTime(61000)
    await expect(port.analyze(current, signal)).rejects.toThrow('PREVIEW_EXPIRED')
    expect(select('start')).toHaveLength(0)
  } finally { vi.useRealTimers() }
})
