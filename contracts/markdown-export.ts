import { Type as T, type Static } from '@sinclair/typebox'
import { id } from './identity.ts'
import { recordReceipt } from './records.ts'

const closed = { additionalProperties: false }
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const empty = T.Array(T.String(), { maxItems: 0 })
const metadata = {
  bytes: T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  sha256: T.String({ pattern: '^[0-9a-f]{64}$' }),
  expiresAt: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' }),
}

// One pinned revision. Reject options this version cannot honor.
export const markdownSelection = T.Object({
  kind: T.Union([T.Literal('record'), T.Literal('workflow')]),
  targets: T.Tuple([id]), versions: T.Tuple([recordReceipt.properties.version]),
  formats: T.Tuple([T.Literal('markdown')]),
  includeFileIds: empty, excludeRefs: empty, redactions: empty,
}, closed)

export const markdownPreview = T.Object({
  previewId: id, snapshotId: id, ...metadata, markdown: T.String({ minLength: 1 }),
  counts: T.Object({ records: count, steps: count, distinctRuns: count }, closed),
  external: count, missing: count, privateWarnings: T.Array(T.String({ minLength: 1 })),
}, closed)

export const markdownConfirmation = T.Object({ previewId: id, allowMissing: T.Boolean() }, closed)
export const markdownResult = T.Object({
  jobId: id, resultId: id, kind: T.Literal('markdown'), state: T.Literal('succeeded'),
  stage: T.Literal('ready'), ...metadata,
}, closed)

export type MarkdownSelection = Static<typeof markdownSelection>
export type MarkdownPreview = Static<typeof markdownPreview>
export type MarkdownConfirmation = Static<typeof markdownConfirmation>
export type MarkdownResult = Static<typeof markdownResult>
