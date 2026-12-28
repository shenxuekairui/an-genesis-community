import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { pixelRange } from './selected-region.ts'
import { sourceRef } from './records.ts'

const closed = { additionalProperties: false }
const modelId = T.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]*$' })
const display = T.String({ minLength: 1, maxLength: 128, pattern: '\\S' })
export const modelOption = T.Object({
  modelId, service: display, name: display, text: T.Boolean(), vision: T.Boolean(),
}, closed)
export const modelList = T.Object({ items: T.Array(modelOption, { maxItems: 64 }) }, closed)

const [page, region, text] = sourceRef.properties.locator.anyOf
export const selectedSource = T.Object({ ...sourceRef.properties, locator: T.Union([page, region, text]) }, closed)
export const modelTarget = T.Object({ recordId: id, version: sourceRef.properties.version }, closed)
const context = T.String({ maxLength: 8192 })
export const previewRequest = T.Object({
  modelId, sourceRefs: T.Array(selectedSource, { minItems: 1, maxItems: 16 }),
  targetVersions: T.Array(modelTarget, { maxItems: 32 }), context,
}, closed)
const scopeDigest = T.String({ pattern: '^[a-f0-9]{64}$' })
export const confirmation = T.Object({ previewId: id, scopeDigest }, closed)
export const renderedInputs = T.Object({
  context, items: T.Array(T.Union([
    T.Object({ kind: T.Literal('text'), text: T.String({ minLength: 1, maxLength: 65536 }) }, closed),
    T.Object({ kind: T.Literal('image'), pngBase64: T.String({ minLength: 12, maxLength: 16777216 }) }, closed),
  ]), { minItems: 1, maxItems: 16 }),
}, closed)
export const modelPreview = T.Object({
  ...confirmation.properties, modelId, renderedInputs,
  expiresAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' }),
}, closed)
export type ModelTarget = Static<typeof modelTarget>
export type ModelOption = Static<typeof modelOption>
export type ModelList = Static<typeof modelList>
export type SelectedSource = Static<typeof selectedSource>
export type PreviewRequest = Static<typeof previewRequest>
export type RenderedInputs = Static<typeof renderedInputs>
export type ModelPreview = Static<typeof modelPreview>
export type Confirmation = Static<typeof confirmation>

export function isModelList(value: unknown): value is ModelList {
  if (!Check(modelList, value)) return false
  const ids = new Set<string>()
  for (const row of value.items) {
    if (!row || ids.has(row.modelId) || (!row.text && !row.vision) ||
        [row.name, row.service, row.modelId].some(text => /[\p{Cc}\p{Cs}\p{Cf}]/u.test(text))) return false
    ids.add(row.modelId)
  }
  return true
}

// Only explicit ranges qualify. A missing locator is never a whole-page grant.
export function selectionKey(source: SelectedSource) {
  const { sourceId, version, locator: l } = source
  const suffix = l.kind === 'text' ? [l.start, l.end] :
    l.kind === 'page' ? [l.page] : [l.page, l.x, l.y, l.w, l.h]
  return [sourceId, version, l.kind, ...suffix].join('/')
}

export function isPreviewRequest(value: unknown): value is PreviewRequest {
  if (!Check(previewRequest, value) || /[\u0000\p{Cs}]/u.test(value.context)) return false
  const refs = new Set<string>(), targets = new Set<string>()
  for (const source of value.sourceRefs) {
    if (!source) return false
    const loc = source.locator
    if (loc.kind === 'text' && (loc.start >= loc.end || loc.end - loc.start > 65536)) return false
    if (loc.kind === 'region' && (!pixelRange(loc.x, loc.w, 1) || !pixelRange(loc.y, loc.h, 1))) return false
    const key = selectionKey(source)
    if (refs.has(key)) return false
    refs.add(key)
  }
  for (const target of value.targetVersions) {
    if (!target || targets.has(target.recordId)) return false
    targets.add(target.recordId)
  }
  return true
}
