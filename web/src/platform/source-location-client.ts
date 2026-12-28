import { Check, Equal } from '@sinclair/typebox/value'
import { createSource, sourceReceipt, type CreateSource } from '../../../contracts/core.ts'
import { isPinnedSource, type SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import { sourceVersion, type SourceVersion } from '../../../contracts/sources.ts'
import { normalizePathLocator, validatePathTextCharacters } from '../../../modules/paths/index.ts'
import { matches } from './draft-validation.ts'
import { SessionRequestError } from './request-error.ts'

export type SourceRead = NonNullable<Awaited<ReturnType<SourceCatalogPort['read']>>>
type External = Extract<CreateSource, { kind: 'external' }>
export type LocationChange = { kind: 'missing' } | {
  kind: 'location', locator: string, details?: { device?: string, filename?: string }
}
type Write = (path: string, options: {
  method: 'POST', operationId: string, body: SourceVersion | CreateSource, signal: AbortSignal
}) => Promise<unknown>

export function locationProblem(source: External, change: LocationChange) {
  if (change.kind === 'missing') return source.details?.missing ? '此版本已标记缺失。' : ''
  const { locator, details } = change
  const oldDevice = source.details?.device ?? source.device
  const path = normalizePathLocator(locator, { allowAbsolute: true })
  if (!path.ok || path.isBrowserFakePath || !path.basename || locator !== locator.trim() ||
      Array.from(locator).length > 4096) return '请核对位置，不能使用空白、越界路径或浏览器占位路径。'
  for (const value of [details?.device, details?.filename]) {
    if (value !== undefined && (!value.trim() || validatePathTextCharacters(value).length ||
        Array.from(value).length > 255)) return '设备和文件名不能留空或含特殊控制字符，最多 255 字。'
  }
  if (details?.filename && /[\\/]/u.test(details.filename)) return '文件名中不能包含目录分隔符。'
  if (!source.details?.missing && locator === source.locator && (details?.device ?? oldDevice) === oldDevice &&
      (details?.filename ?? source.details?.filename) === source.details?.filename) return '请先修改位置、设备或文件名。'
  return ''
}

function expected(source: External, change: LocationChange): External {
  if (change.kind === 'missing') return { ...source, details: { ...source.details, missing: true } }
  const { checkedAt: _check, missing: _missing, ...retained } = source.details ?? {}
  return { ...source, locator: change.locator, details: { ...retained, ...change.details },
    ...(change.details?.device && { device: change.details.device }) }
}

// Only an external version this binding has actually read grants an edit.
// Capture the target, payload and operation ID once, before any async work.
export function sourceLocations(catalog: SourceCatalogPort, write: Write, guard: () => void) {
  const originals = new WeakMap<SourceRead, SourceRead>()
  function active(signal?: AbortSignal) {
    guard()
    signal?.throwIfAborted()
  }
  const read: SourceCatalogPort['read'] = async (key, signal) => {
    active(signal)
    const detail = await catalog.read(key, signal)
    active(signal)
    if (detail && detail.source.kind !== 'managed') originals.set(detail, structuredClone(detail))
    return detail
  }
  function prepareRetelling(detail: SourceRead, text: string, start: number, end: number) {
    active()
    const base = originals.get(detail)
    if (!base || base.source.kind !== 'text' || !Equal(base, detail) || typeof text !== 'string' ||
        !text.trim() || /[\u0000\p{Cs}]/u.test(text) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end <= start) throw new SessionRequestError('INVALID_INPUT')
    let points = 0, content = false
    for (const point of base.source.text) {
      if (points >= start && point.trim()) content = true
      if (++points === end) break
    }
    if (!content || points !== end) throw new SessionRequestError('INVALID_INPUT')
    const parent = { sourceId: base.sourceId, version: base.version, locator: { kind: 'text' as const, start, end } }
    const body: CreateSource = { kind: 'text', text, derivedFrom: parent }
    if (!matches(createSource, body)) throw new SessionRequestError('INVALID_INPUT')
    const operationId = crypto.randomUUID()
    let busy = false, target: { sourceId: string, version: number } | undefined
    return {
      get received() { return !!target },
      async save(signal: AbortSignal) {
        active(signal)
        if (busy) throw new SessionRequestError('BUSY')
        busy = true
        try {
          if (!target) {
            const data = await write('/sources', { method: 'POST', operationId, body: structuredClone(body), signal })
            active(signal)
            if (!Check(sourceReceipt, data) || data.sourceId === base.sourceId || data.version !== 1 ||
                data.files.length) throw new SessionRequestError('INVALID_RESPONSE')
            target = { sourceId: data.sourceId, version: 1 }
          }
          const saved = await read(target, signal)
          if (!saved || !isPinnedSource(saved, target) || saved.parentVersion !== null || saved.note !== null ||
              !Equal(saved.source, body)) throw new SessionRequestError('INVALID_RESPONSE')
          return saved
        } finally { busy = false; active(signal) }
      },
    }
  }
  function prepareLocation(detail: SourceRead, input: LocationChange) {
    active()
    const base = originals.get(detail)
    if (!base || base.source.kind !== 'external' || !Equal(base, detail) || base.version >= 999999999 ||
        !isPinnedSource(base, { sourceId: base.sourceId, version: base.version })) {
      throw new SessionRequestError('INVALID_INPUT')
    }
    const raw = { baseVersion: base.version, change: input }
    if (!matches(sourceVersion, raw)) throw new SessionRequestError('INVALID_INPUT')
    const body = structuredClone(raw)
    const { change } = body
    if ((change.kind !== 'missing' && change.kind !== 'location') ||
        change.kind === 'location' && Object.keys(change.details ?? {}).some(key => !['device', 'filename'].includes(key)) ||
        locationProblem(base.source, change)) throw new SessionRequestError('INVALID_INPUT')
    const target = { sourceId: base.sourceId, version: base.version + 1 }
    const next = expected(base.source, change)
    const operationId = crypto.randomUUID()
    let busy = false
    let received = false
    return {
      get received() { return received },
      async save(signal: AbortSignal) {
        active(signal)
        if (busy) throw new SessionRequestError('BUSY')
        busy = true
        try {
          if (!received) {
            const result = await write('/sources/' + base.sourceId + '/versions', {
              method: 'POST', operationId, body: structuredClone(body), signal,
            })
            active(signal)
            if (!Check(sourceReceipt, result) || result.sourceId !== target.sourceId ||
                result.version !== target.version || result.files.length) throw new SessionRequestError('INVALID_RESPONSE')
            received = true
          }
          const saved = await read(target, signal)
          if (!saved || !isPinnedSource(saved, target) || saved.note !== base.note || !Equal(saved.source, next)) {
            throw new SessionRequestError('INVALID_RESPONSE')
          }
          return saved
        } finally {
          busy = false
          active(signal)
        }
      },
    }
  }
  return { list: catalog.list, read, prepareLocation, prepareRetelling }
}

export type LocationCatalog = ReturnType<typeof sourceLocations>
