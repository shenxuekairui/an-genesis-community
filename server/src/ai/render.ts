import { Check } from '@sinclair/typebox/value'
import { isModelList, isPreviewRequest, renderedInputs, type ModelOption, type PreviewRequest,
  type RenderedInputs, type SelectedSource } from '../../../contracts/model-preview.ts'
import { withinImageLimits } from './image-limits.ts'
import { selectPage, selectText } from './selection.ts'

type SelectedMaterial = { kind: 'text', text: string } | { kind: 'image', page: number, bytes: Uint8Array }
type Reader = (ref: SelectedSource, signal: AbortSignal) => Promise<SelectedMaterial>
const maxInputBytes = 16 * 1024 * 1024

function invalid(): never { throw new Error('INVALID_PREVIEW') }

// Snapshot plain wire values once, before validation and any asynchronous
// resolution. Never invoke an accessor to discover what the caller selected.
function snapshot(value: unknown, depth = 0): unknown {
  if (depth > 6) invalid()
  if (value === null || typeof value !== 'object') return value
  const array = Array.isArray(value)
  if (array ? value.length > 32 : ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid()
  const result = array ? [] : Object.create(null)
  const keys = Reflect.ownKeys(value)
  if (keys.length > 40 || (array && keys.length !== value.length + 1)) invalid()
  for (const key of keys) {
    if (array && key === 'length') continue
    const prop = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !prop?.enumerable || !Object.hasOwn(prop, 'value')) invalid()
    if (array && key !== String(result.length)) invalid()
    result[key] = snapshot(prop.value, depth + 1)
  }
  return result
}

export function wireSnapshot(value: unknown) {
  try { return snapshot(value) } catch { return null }
}

// Host supplies a reader bound to one authorized space and exact revision.
// The return value is the entire provider payload. No record ID, original
// name, target or source locator is implicitly attached to the prompt.
export async function renderSelections(scope: PreviewRequest, model: ModelOption, read: Reader,
  signal: AbortSignal): Promise<RenderedInputs> {
  try {
    signal.throwIfAborted()
    const selected = snapshot(scope)
    const list = { items: [snapshot(model)] }
    if (!isPreviewRequest(selected) || !isModelList(list)) invalid()
    const option = list.items[0]!
    if (option.modelId !== selected.modelId || (selected.context && !option.text) ||
        selected.sourceRefs.some(s => s.locator.kind === 'text' ? !option.text : !option.vision)) invalid()
    const result: RenderedInputs = { context: selected.context, items: [] }
    let size = Buffer.byteLength(result.context)
    for (const ref of selected.sourceRefs) {
      signal.throwIfAborted()
      const input = await read(structuredClone(ref), signal)
      signal.throwIfAborted()
      if (input.kind === 'text' && ref.locator.kind === 'text') {
        const text = selectText(input.text, ref.locator)
        size += Buffer.byteLength(text)
        result.items.push({ kind: 'text', text })
      } else if (input.kind === 'image' && ref.locator.kind !== 'text') {
        const png = await selectPage(input.bytes, input.page, ref.locator, signal)
        size += 4 * Math.ceil(png.byteLength / 3)
        if (size > maxInputBytes) invalid()
        result.items.push({ kind: 'image', pngBase64: png.toString('base64') })
      } else invalid()
      if (size > maxInputBytes) invalid()
    }
    signal.throwIfAborted()
    if (!Check(renderedInputs, result) || !withinImageLimits(option.modelId, result)) invalid()
    return result
  } catch {
    throw new Error(signal.aborted ? 'PREVIEW_CANCELLED' : 'INVALID_PREVIEW')
  }
}
