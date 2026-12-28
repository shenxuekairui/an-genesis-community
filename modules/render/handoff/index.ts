import { handoffDocuments, isHandoffInput, type HandoffInput } from '../../../contracts/handoff-input.ts'

type DocumentPath = Exclude<typeof handoffDocuments[number], 'manifest.json'>
type Managed = Extract<HandoffInput['sources'][number], { kind: 'managed' }>
type ExternalEntry = { code: string, version: number, status: 'external' }
type AttachmentEntry = { code: string, version: number, slot: number } & Managed['files'][number]
export type HandoffEntry = { path: DocumentPath, status: 'included' } | ExternalEntry | AttachmentEntry

export type HandoffManifestDraft = {
  format: 'eln-handoff-manifest', formatVersion: 1, asOf: string, entries: HandoffEntry[],
}
export type HandoffPlan = { workflowJson: string, manifestDraft: HandoffManifestDraft, paths: string[] }

function invalid(): never { throw new Error('INVALID_HANDOFF_INPUT') }

// Pin plain JSON data before validating or serializing. Accessors, toJSON
// hooks and hidden array fields must never supply a second, unreviewed value.
function snapshot(value: unknown, depth = 0): unknown {
  if (depth > 16) invalid()
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object') invalid()
  const array = Array.isArray(value)
  const proto = Object.getPrototypeOf(value)
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid()
  const copy = array ? [] : Object.create(null)
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) invalid()
  for (const key of keys) {
    if (array && key === 'length') continue
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !field?.enumerable || !Object.hasOwn(field, 'value')) invalid()
    if (array && key !== String(copy.length)) invalid()
    copy[key] = snapshot(field.value, depth + 1)
  }
  return copy
}

function pin(input: HandoffInput): HandoffInput {
  try {
    const projected = snapshot(input)
    if (isHandoffInput(projected)) return projected
  } catch {
    // Never report a private input value or a caller's exception text.
  }
  return invalid()
}

// The caller has already authorized and redacted this single revision. D03
// supplies generatedAt, snapshotId and document sizes/digests, and verifies
// the actual attachment bytes before turning this plan into a package.
export function renderHandoff(input: HandoffInput): HandoffPlan {
  const { process, graph, method, runs, measurements, analyses, sources, fields } = pin(input)
  const { asOf, steps: rows, ...execution } = process
  const steps = rows.map((row, i) => ({ order: i + 1, ...row, ...graph?.[i] }))
  const decisions = steps.flatMap(({ order, decision, reason, next }) =>
    decision || reason || next ? [{ step: order, decision, reason, next }] : [])

  const paths: string[] = [...handoffDocuments]
  const entries: HandoffEntry[] = []
  for (const path of handoffDocuments) {
    if (path !== 'manifest.json') entries.push({ path, status: 'included' })
  }
  const externalFiles: ExternalEntry[] = []
  for (const source of sources) {
    const { code, version } = source
    if (source.kind === 'external') {
      const ref: ExternalEntry = { code, version, status: 'external' }
      entries.push(ref)
      externalFiles.push(ref)
    } else if (source.kind === 'managed') {
      for (const [i, file] of source.files.entries()) {
        // Slot counts every file of this source version. Path ordinals count
        // only included files across the entire workflow, as checked by K7.
        entries.push({ code, version, slot: i + 1, ...file })
        if (file.status === 'included') paths.push(file.path)
      }
    }
  }
  const workflow = {
    format: 'eln-handoff', formatVersion: 1, asOf, method: method ?? null, execution, steps,
    runs, measurements, analyses, decisions, sources, externalFiles, ...(fields?.length ? { fields } : {}),
  }
  return {
    workflowJson: JSON.stringify(workflow, null, 2) + '\n',
    manifestDraft: { format: 'eln-handoff-manifest', formatVersion: 1, asOf, entries },
    paths,
  }
}
