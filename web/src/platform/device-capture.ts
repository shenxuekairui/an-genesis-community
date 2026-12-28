import { Capacitor, registerPlugin } from '@capacitor/core'
import { Type as T } from '@sinclair/typebox'
import { draftInput } from '../../../contracts/drafts.ts'
import type { MobileCaptureNativeAction } from '../features/mobile-capture/index.ts'
import type { mobileOriginals } from './mobile-originals.ts'
import { matches } from './draft-validation.ts'

type Kind = MobileCaptureNativeAction['kind']
const capture = registerPlugin<{
  capture(params: { kind: Kind, generation: string, requestId: string }): Promise<unknown>
  cancel(params: { generation: string, requestId: string }): Promise<unknown>
}>('DeviceCapture')
const batch = T.Object({
  files: T.Array(draftInput.properties.files.items, { minItems: 1 }),
  skipped: T.Integer({ minimum: 0 }),
}, { additionalProperties: false })

export const canCapture = () => Capacitor.isPluginAvailable('DeviceCapture')

export function cancelCapture(generation: string, requestId: string) {
  return capture.cancel({ generation, requestId })
}

export async function captureOriginals(kind: Kind, generation: string, requestId: string, signal: AbortSignal,
  originals: ReturnType<typeof mobileOriginals>, active: () => boolean) {
  if (!active()) throw new Error('CANCELLED')
  const result = await capture.capture({ kind, generation, requestId })
  if (!active()) throw new Error('CANCELLED')
  if (!matches(batch, result) || !Number.isSafeInteger(result.skipped) ||
      new Set(result.files.map(file => file.localFileId)).size !== result.files.length ||
      (kind === 'camera-retake' && result.files.length !== 1)) throw new Error('INVALID_RESPONSE')
  const files: File[] = []
  // Bound each read to one original at a time and never reorder a partial batch.
  for (const receipt of result.files) {
    if (!active()) throw new Error('CANCELLED')
    files.push(await originals.read(receipt, generation, signal))
  }
  if (!active()) throw new Error('CANCELLED')
  return { files, skipped: result.skipped }
}
