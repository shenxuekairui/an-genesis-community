import { Type as T, type Static } from '@sinclair/typebox'

// Only the agreed transport types live here. No database types or server secrets.
const closed = { additionalProperties: false }
const id = T.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' })
const digest = T.String({ pattern: '^[0-9a-f]{64}$' })
const name = T.String({ minLength: 1, maxLength: 255 })
const version = T.Integer({ minimum: 1 })

export const session = T.Object({
  userId: id, spaceId: id, canInvite: T.Boolean(), aiEnabled: T.Boolean(),
  promptBytes: T.Integer({ minimum: 0 }), maxFileBytes: T.Integer({ minimum: 1 }),
}, closed)
export type Session = Static<typeof session>

const file = T.Object({
  localFileId: id, name, relativePath: T.Optional(T.String({ minLength: 1, maxLength: 4096 })),
  capturedAt: T.Optional(T.String({ minLength: 20, maxLength: 35 })),
  bytes: T.Integer({ minimum: 0 }), sha256: digest, mediaType: name,
}, closed)
export const externalDetails = T.Object({
  missing: T.Optional(T.Literal(true)), device: T.Optional(name), filename: T.Optional(name),
  note: T.Optional(T.String({ maxLength: 4096 })),
  checkedAt: T.Optional(T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' })),
}, closed)
// A manual retelling pins one text selection. Neither a model response nor
// the words in a note can supply a trusted parent on the author's behalf.
export const textParent = T.Object({
  sourceId: id, version: T.Integer({ minimum: 1, maximum: 2147483647 }),
  locator: T.Object({ kind: T.Literal('text'), start: T.Integer({ minimum: 0, maximum: 2147483646 }),
    end: T.Integer({ minimum: 1, maximum: 2147483647 }) }, closed),
}, closed)
export type TextParent = Static<typeof textParent>
export const createSource = T.Union([
  T.Object({ kind: T.Literal('text'), text: T.String({ minLength: 1 }), title: T.Optional(name),
    derivedFrom: T.Optional(textParent) }, closed),
  T.Object({ kind: T.Literal('managed'), files: T.Array(file, { minItems: 1 }), title: T.Optional(name) }, closed),
  T.Object({
    kind: T.Literal('external'), details: T.Optional(externalDetails), locator: T.String({ minLength: 1, maxLength: 4096 }),
    device: T.Optional(name), title: T.Optional(name),
  }, closed),
])
export type CreateSource = Static<typeof createSource>

export const sourceReceipt = T.Object({
  sourceId: id, version,
  files: T.Array(T.Object({
    localFileId: id, fileId: id, state: T.Union([T.Literal('pending'), T.Literal('verified')]),
  }, closed)),
}, closed)
export type SourceReceipt = Static<typeof sourceReceipt>

// A device view model. Never infer a local write from a network response.
export type SaveState =
  | { state: 'unsaved' | 'local' | 'syncing' | 'synced' }
  | { state: 'partial', pendingCount: number }
  | { state: 'failed', code: string, localCopy: boolean }
  | { state: 'conflict', baseVersion: number, currentVersion: number }
