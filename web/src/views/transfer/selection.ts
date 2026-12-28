import type { HandoffInput } from '../../../../contracts/handoff-input.ts'
import type { MarkdownConfirmation, MarkdownPreview } from '../../../../contracts/markdown-export.ts'

export type TransferScope = 'process' | 'method' | 'handoff'

// The host resolves this position in the authorized source revision. Display
// names are not identifiers. Slots start at 1 and include unselected files.
export type TransferSlot = Readonly<{ code: string, version: number, slot: number }>

export type TransferSelection = Readonly<{
  binding: string
  scope: TransferScope
  includeMethod: boolean
  files: readonly TransferSlot[]
  excludeRefs: readonly string[]
}>

type Workflow = Readonly<{ code: string, version: number, asOf: string }>
export type TransferRequest =
  | Readonly<{ scope: 'process', workflow: Workflow }>
  | Readonly<{ scope: 'method', methodVersion: number }>
  | Readonly<{
    scope: 'handoff', workflow: Workflow, methodVersion?: number,
    files: readonly TransferSlot[], excludeRefs: readonly string[],
  }>

// A host maps the selected positions to its private IDs, applies permissions
// and redactions, and returns a frozen preview. Only display labels cross back.
export type TransferPreview = Readonly<Pick<MarkdownPreview,
  'previewId' | 'snapshotId' | 'bytes' | 'counts' | 'external' | 'missing'>> & {
  readonly privateWarnings: readonly string[]
  readonly redactions?: readonly string[]
  /** For a handoff, one position for each selected original that could not be read. */
  readonly missingFiles?: readonly TransferSlot[]
}

export type TransferViewProps = Readonly<{
  /** Change on session, authorization or workflow context changes, even on re-entry. */
  contextKey: string
  input: HandoffInput
  /** Use null for the safe initial choice. */
  selection: TransferSelection | null
  onChange: (next: TransferSelection) => void
  onPreview: (request: TransferRequest, signal: AbortSignal) => Promise<TransferPreview>
  onConfirm: (confirmation: MarkdownConfirmation, signal: AbortSignal) => Promise<void>
  onCancel?: () => void
  disabled?: boolean
}>

export function slotKey(file: TransferSlot) {
  return file.code + '/' + file.version + '/' + file.slot
}

export function attachments(input: HandoffInput) {
  return input.sources.flatMap(source => source.kind !== 'managed' ? [] :
    source.files.map((file, index) => ({
      ref: { code: source.code, version: source.version, slot: index + 1 },
      name: file.name, status: file.status, bytes: file.status === 'included' ? file.bytes : undefined,
    })))
}

export function discussionCodes(input: HandoffInput) {
  return input.process.records.filter(record => record.kind === 'discussion').map(record => record.code)
}

export function startTransfer(contextKey: string, input: HandoffInput, scope: TransferScope = 'process'): TransferSelection {
  const { code, version, asOf } = input.process
  return {
    binding: JSON.stringify([contextKey, code, version, asOf, input.method?.version]),
    scope, includeMethod: scope === 'method', files: [],
    excludeRefs: scope === 'handoff' ? discussionCodes(input) : [],
  }
}

function subset(values: readonly string[], choices: readonly string[]) {
  const allowed = new Set(choices)
  return new Set(values).size === values.length && values.every(value => allowed.has(value))
}

export function requestFor(input: HandoffInput, selection: TransferSelection): TransferRequest | null {
  const { code, version, asOf } = input.process
  const workflow = { code, version, asOf }
  if (selection.scope === 'method') {
    return input.method ? { scope: 'method', methodVersion: input.method.version } : null
  }
  if (selection.scope === 'process') return { scope: 'process', workflow }
  const available = attachments(input)
  const chosen = selection.files.map(slotKey)
  if (selection.scope !== 'handoff' || (selection.includeMethod && !input.method) ||
    !subset(chosen, available.map(f => slotKey(f.ref))) ||
    !subset(selection.excludeRefs, discussionCodes(input))) return null
  const selected = new Set(chosen)
  return {
    scope: 'handoff', workflow,
    ...(selection.includeMethod && input.method ? { methodVersion: input.method.version } : {}),
    // Preserve the authorized source order, independent of checkbox click order.
    files: available.filter(file => selected.has(slotKey(file.ref))).map(file => file.ref),
    excludeRefs: [...selection.excludeRefs],
  }
}

export function validPreview(preview: TransferPreview, request: TransferRequest) {
  const { counts, missing, external, bytes, missingFiles = [], redactions = [], privateWarnings } = preview
  if (!preview.previewId.trim() || !preview.snapshotId.trim() || !bytes ||
    !Array.isArray(privateWarnings) || !Array.isArray(redactions) || !Array.isArray(missingFiles) ||
    ![bytes, counts.steps, counts.records, counts.distinctRuns, external, missing]
      .every(n => Number.isSafeInteger(n) && n >= 0) ||
    ![...privateWarnings, ...redactions].every(label => typeof label === 'string' && label.trim())) return false
  if (request.scope === 'handoff') {
    return missingFiles.length === missing && subset(missingFiles.map(slotKey), request.files.map(slotKey))
  }
  if (missingFiles.length) return false
  return request.scope === 'process' ||
    !(external || missing || counts.records || counts.distinctRuns || privateWarnings.length || redactions.length)
}
