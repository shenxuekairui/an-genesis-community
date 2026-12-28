import { Check, Equal } from '@sinclair/typebox/value'
import { createSource, sourceReceipt, type SourceReceipt } from '../../../contracts/core.ts'
import { recordHistory } from '../../../contracts/device-history.ts'
import { id, preferences } from '../../../contracts/identity.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import { isModelList, modelPreview, type PreviewRequest } from '../../../contracts/model-preview.ts'
import { isModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { createRecord, recordReceipt, type CreateRecord, type RecordReceipt } from '../../../contracts/records.ts'
import { organizePhotoReport } from './photo-ai-report.ts'
import type { AiPreparation, PhotoAiPort, PhotoAiRequest, PhotoChoice, PhotoReceipt } from './photo-ai-types.ts'

type Options = {
  generation: string
  resolve: (photo: PhotoChoice) => PhotoReceipt
  request: (args: PhotoAiRequest) => Promise<{ status: number, body: string }>
  expire: () => void
}
type Attempt = { key: string, body: string, receipt?: RecordReceipt }
type Upload = { body: string, key: string, slots: string[], receipt?: SourceReceipt }
const modelId = 'deepseek-flash'
const jsonLimit = 64 * 1024
const key = () => crypto.randomUUID()
function fail(code = 'INVALID_RESPONSE'): never { throw new Error(code) }
function encode(input: unknown) {
  const body = JSON.stringify(input)
  if (new TextEncoder().encode(body).byteLength > jsonLimit) fail('INVALID_INPUT')
  return body
}

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(handle); reject(signal.reason) }
    const handle = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, 600)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
  })
}

function readJob(value: unknown, jobId?: string) {
  if (!Check(modelJob, value) || value.modelId !== modelId || value.retryOf ||
      (jobId && value.jobId !== jobId)) fail()
  return value
}

// Keep the K2 slot order pinned through every partial PUT and the final read.
function verify(value: unknown, files: PhotoReceipt[], prior?: SourceReceipt) {
  if (!Check(sourceReceipt, value) || value.version !== 1 || value.files.length !== files.length ||
      (prior && value.sourceId !== prior.sourceId) ||
      new Set(value.files.map(row => row.fileId)).size !== files.length ||
      value.files.some((row, i) => row.localFileId !== files[i]!.localFileId ||
        (prior && row.fileId !== prior.files[i]!.fileId))) fail()
  return value
}

export function createPhotoAiPort({ generation, resolve, request, expire }: Options): PhotoAiPort {
  if (!Check(id, generation)) fail('SESSION_EXPIRED')
  let expired = false
  let unavailableText: string | null = null
  let uploading: Upload | undefined
  let ticket: { original: AiPreparation, snapshot: AiPreparation, consumed: boolean, reviewed: boolean,
    save?: Attempt } | undefined
  let busy = false
  function revoked(): never {
    if (!expired) {
      expired = true
      ticket = undefined
      uploading = undefined
      expire()
    }
    return fail('SESSION_EXPIRED')
  }

  // A late job creation is the only reply needed after cancellation. Its ID
  // lets us retire that job without resubmitting the confirmation.
  async function call(params: Omit<PhotoAiRequest, 'generation'>, signal: AbortSignal, expected = 200): Promise<unknown> {
    signal.throwIfAborted()
    if (expired) revoked()
    let response: Awaited<ReturnType<Options['request']>>
    try { response = await request({ generation, ...params }) } catch (error) {
      if (error instanceof Error && ['SESSION_EXPIRED', 'STALE_SESSION'].includes(error.message)) revoked()
      signal.throwIfAborted()
      return fail('NETWORK')
    }
    if (expired || response.status === 401 || response.status === 403) revoked()
    if (params.action !== 'start') signal.throwIfAborted()
    if (response.status === 429 || response.status === 402) fail('QUOTA')
    if (response.status === 409 && params.action === 'start') fail('PREVIEW_EXPIRED')
    if (response.status !== expected) fail(response.status === 400 ? 'INVALID_INPUT' : 'NETWORK')
    try { return JSON.parse(response.body) } catch { return fail() }
  }

  async function exclusive<T>(signal: AbortSignal, work: () => Promise<T>) {
    signal.throwIfAborted()
    if (expired) revoked()
    if (busy) fail('INVALID_INPUT')
    busy = true
    try { return await work() } finally { busy = false }
  }

  async function models(signal: AbortSignal, requireVision = true) {
    const list = await call({ action: 'models' }, signal)
    if (!isModelList(list)) fail()
    if (requireVision && !list.items.some(m => m.service === 'DeepSeek' && m.modelId === modelId && m.vision)) {
      fail('MODEL_UNAVAILABLE')
    }
    return list.items
  }

  async function preference(signal: AbortSignal) {
    const pref = await call({ action: 'preferences' }, signal)
    if (!Check(preferences, pref)) fail()
    return pref
  }

  async function prepare(photos: readonly PhotoChoice[], signal: AbortSignal) {
    ticket = undefined
    if (photos.length < 1 || photos.length > 4) fail('INVALID_INPUT')
    const files = photos.map(photo => {
      const file = { ...resolve(photo) }
      if (!/^image\/(jpeg|png|webp)$/i.test(file.mediaType) || file.bytes <= 0 ||
          file.bytes !== photo.file.size || file.name !== photo.file.name ||
          file.mediaType.toLowerCase() !== photo.file.type.toLowerCase()) fail('INVALID_INPUT')
      return file
    })
    const source = { kind: 'managed', files }
    if (!Check(createSource, source) || new Set(files.map(f => f.localFileId)).size !== files.length) fail('INVALID_INPUT')
    const body = encode(source)
    const pref = await preference(signal)
    if (!pref.aiEnabled || pref.visionModelId !== modelId) fail('AI_DISABLED')
    await models(signal)

    if (uploading?.body !== body) uploading = { key: key(), body, slots: files.map(key) }
    const batch = uploading
    if (!batch.receipt) {
      batch.receipt = verify(await call({ action: 'source', key: batch.key, body }, signal, 201), files)
    }
    const { sourceId } = batch.receipt
    async function checkReceipt() {
      return verify(await call({ action: 'receipt', id: sourceId }, signal), files, batch.receipt)
    }
    let latest = await checkReceipt()
    for (const [index, { localFileId, bytes, sha256 }] of files.entries()) {
      const slot = latest.files[index]!
      if (slot.state === 'verified') continue
      latest = verify(await call({ action: 'upload', sourceId, id: slot.fileId, key: batch.slots[index]!,
        file: { localFileId, bytes, sha256 } }, signal), files, batch.receipt)
      if (latest.files[index]!.state !== 'verified') fail()
    }
    if ((await checkReceipt()).files.some(slot => slot.state !== 'verified')) fail()

    const scope: PreviewRequest = { modelId, context: '', targetVersions: [], sourceRefs: files.map((_, i) =>
      ({ sourceId, version: 1, locator: { kind: 'page', page: i + 1 } })) }
    const preview = await call({ action: 'preview', body: encode(scope) }, signal)
    if (!Check(modelPreview, preview) || preview.modelId !== modelId || preview.renderedInputs.context !== '' ||
        preview.renderedInputs.items.length !== files.length ||
        preview.renderedInputs.items.some(item => item.kind !== 'image' || !item.pngBase64.startsWith('iVBORw0KGgo')) ||
        !(Date.parse(preview.expiresAt) > Date.now())) fail()
    const original = { request: scope, preview }
    ticket = { original, snapshot: structuredClone(original), consumed: false, reviewed: false }
    return original
  }

  function bound(p: AiPreparation) {
    if (!ticket || p !== ticket.original || !Equal(p, ticket.snapshot)) fail('PREVIEW_EXPIRED')
    return ticket
  }

  async function analyze(p: AiPreparation, signal: AbortSignal) {
    const active = bound(p)
    const { preview, request: scope } = active.snapshot
    if (active.consumed || Date.parse(preview.expiresAt) <= Date.now()) fail('PREVIEW_EXPIRED')
    active.consumed = true
    const { previewId, scopeDigest } = preview
    let job: ModelJob | undefined
    let cancelled = false
    function cancel() {
      if (cancelled || !job || !['queued', 'running'].includes(job.status)) return
      cancelled = true
      void call({ action: 'cancel', id: job.jobId, key: key() }, new AbortController().signal).catch(() => {})
    }
    try {
      job = readJob(await call({ action: 'start', key: key(), body: encode({ previewId, scopeDigest }) }, signal, 202))
      signal.addEventListener('abort', cancel, { once: true })
      signal.throwIfAborted()
      const until = performance.now() + 75000
      while (job.status === 'running' || job.status === 'queued') {
        if (performance.now() >= until) fail('NETWORK')
        await pause(signal)
        job = readJob(await call({ action: 'job', id: job.jobId }, signal), job.jobId)
      }
      if (job.status !== 'succeeded') {
        if (job.failure === 'quota') fail('QUOTA')
        if (job.failure === 'scope_changed') fail('PREVIEW_EXPIRED')
        fail(job.failure === 'invalid_response' ? 'INVALID_RESPONSE' : 'MODEL_UNAVAILABLE')
      }
      const suggestions = await call({ action: 'suggestions', id: job.jobId }, signal)
      if (!isModelSuggestions(suggestions, scope)) fail()
      const report = organizePhotoReport(suggestions, scope.sourceRefs.length)
      active.reviewed = true
      return report
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  }

  return {
    async settings(signal) {
      unavailableText = null
      const pref = await preference(signal)
      const enabled = pref.aiEnabled && pref.visionModelId === modelId
      if (enabled && !pref.textModelId) return { enabled }
      const options = await models(signal, !enabled)
      if (pref.textModelId && !options.some(m => m.text && m.modelId === pref.textModelId)) {
        unavailableText = pref.textModelId
        return { enabled, clearTextModel: true }
      }
      return { enabled }
    },
    configure: (enabled, signal, clearTextModel) => exclusive(signal, async () => {
      ticket = undefined
      const { version: baseVersion, textModelId } = await preference(signal)
      const options = enabled ? await models(signal) : []
      const stale = enabled && textModelId !== null && !options.some(m => m.text && m.modelId === textModelId)
      // Consent applies only to the unavailable choice shown before this request.
      if (stale && (clearTextModel !== true || unavailableText !== textModelId)) fail('INVALID_INPUT')
      const patch = { baseVersion, aiEnabled: enabled, ...(enabled ? { visionModelId: modelId } : {}),
        ...(stale ? { textModelId: null } : {}) }
      const saved = await call({ action: 'configure', key: key(), body: encode(patch) }, signal)
      if (!Check(preferences, saved) || saved.aiEnabled !== enabled || (enabled && saved.visionModelId !== modelId) ||
          saved.textModelId !== (stale ? null : textModelId)) fail()
      unavailableText = null
    }),
    prepare: (photos, signal) => exclusive(signal, () => prepare(photos, signal)),
    analyze: (p, signal) => exclusive(signal, () => analyze(p, signal)),
    save: (p, report, signal) => exclusive(signal, async () => {
      const active = bound(p)
      if (!active.reviewed) fail('INVALID_INPUT')
      const { body, sections } = report
      const input: CreateRecord = { kind: 'experiment', execution: 'draft',
        sourceRefs: active.snapshot.request.sourceRefs, body, sections }
      if (!Check(createRecord, input) || ![body, ...Object.values(sections)].some(s => s.trim()) ||
          [body, ...Object.values(sections)].some(s => /[\0\p{Cs}]/u.test(s))) fail('INVALID_INPUT')
      const json = encode(input)
      // Never create a second record for an ambiguous reply. The user can
      // explicitly repeat the same write, or just the history check.
      if (active.save && active.save.body !== json) fail('SAVE_UNCONFIRMED')
      const attempt: Attempt = active.save ??= { body: json, key: key() }
      try {
        if (!attempt.receipt) {
          const saved = await call({ action: 'record', key: attempt.key, body: attempt.body }, signal, 201)
          if (!Check(recordReceipt, saved) || saved.version !== 1 || saved.runId) fail()
          attempt.receipt = saved
        }
        const { recordId, revisionId } = attempt.receipt
        const history = await call({ action: 'history', id: recordId }, signal)
        if (!Check(recordHistory, history)) fail()
        const first = history.items[0]!
        const snapshot = first.snapshot
        if (first.action !== 'create' || first.version !== 1 || first.revisionId !== revisionId ||
            snapshot.revisionId !== revisionId || snapshot.recordId !== recordId || snapshot.version !== 1 ||
            snapshot.kind !== 'experiment' || snapshot.execution !== 'draft' || snapshot.runId ||
            snapshot.body !== body || !Equal(snapshot.sections, sections) ||
            !Equal(snapshot.sourceRefs, input.sourceRefs)) fail()
        return { ...attempt.receipt }
      } catch {
        signal.throwIfAborted()
        if (expired) revoked()
        return fail('SAVE_UNCONFIRMED')
      }
    }),
  }
}
