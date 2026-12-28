import { Type as T, type Static } from '@sinclair/typebox'
import { createSource, type SaveState } from './core.ts'
import { id } from './identity.ts'

const closed = { additionalProperties: false }
const file = createSource.anyOf[1].properties.files.items
export const draftInput = T.Object({
  draftId: id,
  expectedVersion: T.Integer({ minimum: 0 }),
  text: T.String(),
  files: T.Array(file),
  external: T.Array(createSource.anyOf[2]),
}, closed)
export type DraftInput = Static<typeof draftInput>
export type DraftSnapshot = {
  draftId: string
  version: number
  state: SaveState
}

// A11 supplies an ordered manifest, never a file path. The host owns the partition,
// Web File handles or native slots, byte checks, operation IDs and durable receipts.
export interface DraftPort {
  save(input: DraftInput, signal?: AbortSignal): Promise<DraftSnapshot>
  retry(draftId: string, version: number): Promise<void>
  cancel(draftId: string, version: number): Promise<void>
  subscribe(listener: (snapshot: DraftSnapshot) => void): () => void
}

export function validDraft(input: DraftInput) {
  const keys = input.files.map(file => file.localFileId)
  return Boolean(input.text.trim() || keys.length || input.external.length) && new Set(keys).size === keys.length
}
