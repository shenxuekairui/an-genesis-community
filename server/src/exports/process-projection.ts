import { isDeepStrictEqual } from 'node:util'
import { Ajv } from 'ajv'
import { isProcessSnapshot, type ProcessSnapshot, type ProcessRecord } from '../../../contracts/process.ts'
import { recordDetail, type Locator, type RecordDetail, type SourceRef } from '../../../contracts/records.ts'
import { sourceDetail, type SourceDetail } from '../../../contracts/sources.ts'
import { isWorkflowDetail, type WorkflowDetail } from '../../../contracts/workflows.ts'
import { validateExecution, validateLocator, validateOccurred } from '../records/validation.ts'

type Selection =
  | Pick<Extract<ProcessSnapshot, { scope: 'record' }>, 'scope' | 'title' | 'asOf'>
  | Pick<Extract<ProcessSnapshot, { scope: 'workflow' }>, 'scope' | 'title' | 'asOf' | 'code' | 'version' | 'question' | 'steps'>
type Evidence = ProcessRecord['evidence'][number]
const schemas = new Ajv()
const validRow = schemas.compile<RecordDetail>(recordDetail)
const validSource = schemas.compile<SourceDetail>(sourceDetail)
const displayCode = /^[A-Z][A-Z0-9]{0,11}-[0-9]{1,12}$/
function invalid(): never { throw new Error('INVALID_PROCESS_INPUT') }

// Compare UTC fractions without rounding later edits into the cutoff millisecond.
function instant(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) invalid()
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== value.slice(0, 19)) invalid()
  return value.slice(0, 19) + '.' + value.slice(20, -1).replace(/0+$/, '')
}

function location(locator: Locator) {
  switch (locator.kind) {
    case 'text': return `码点 [${locator.start}, ${locator.end})`
    case 'page': return `第 ${locator.page} 页`
    case 'region': return `第 ${locator.page} 页，归一化区域 (${locator.x}, ${locator.y}, ${locator.w}, ${locator.h})`
    // Sheet names can carry private project or sample names.
    case 'cell': return `第 ${locator.row} 行，第 ${locator.column} 列`
  }
}

// Within one authorized snapshot a server file identifies one immutable
// original. Its local ID is unique only within its source. A reorder changes
// page numbers, never that mapping or the verification state of the file.
function indexSources(sources: readonly SourceDetail[], cutoff: string) {
  const byVersion = new Map<string, { source: SourceDetail['source'], pending: Set<string> }>()
  const bySlot = new Map<string, string>()
  const byFile = new Map<string, { slot: string, bytes: number, sha256: string, state: string }>()
  for (const detail of sources) {
    if (!validSource(detail) || instant(detail.createdAt) > cutoff) invalid()
    const { source, sourceId, version, parentVersion, files } = detail
    const key = sourceId + '/' + version
    if (byVersion.has(key) || version > 2147483647 || parentVersion !== (version === 1 ? null : version - 1)) invalid()

    const manifest = source.kind === 'managed' ? source.files : []
    const expected = new Map(manifest.map(file => [file.localFileId, file]))
    if (expected.size !== manifest.length || files.length !== manifest.length) invalid()
    const pending = new Set<string>()
    for (const { fileId, localFileId, state } of files) {
      const entry = expected.get(localFileId)
      if (!entry || !Number.isSafeInteger(entry.bytes)) invalid()
      expected.delete(localFileId)
      const slot = sourceId + '/' + localFileId
      const prior = byFile.get(fileId)
      if (bySlot.has(slot) && bySlot.get(slot) !== fileId) invalid()
      if (prior && (prior.slot !== slot || prior.bytes !== entry.bytes ||
          prior.sha256 !== entry.sha256 || prior.state !== state)) invalid()
      bySlot.set(slot, fileId)
      byFile.set(fileId, { slot, bytes: entry.bytes, sha256: entry.sha256, state })
      if (state === 'pending') pending.add(localFileId)
    }
    byVersion.set(key, { source, pending })
  }
  return byVersion
}

// Reconcile immutable A05 identities before dropping them from the display
// snapshot. Selected revisions may be sparse and arrive in display order.
function verifyHistory(rows: ReadonlyMap<string, RecordDetail>) {
  const previous = new Map<string, RecordDetail>()
  const revisions = new Set<string>()
  const runs = new Map<string, string>()
  const events = new Set<string>()
  for (const row of [...rows.values()].sort((a, b) => a.version - b.version)) {
    const prior = previous.get(row.recordId)
    if (revisions.has(row.revisionId) || prior?.version === row.version) invalid()
    revisions.add(row.revisionId)
    if (prior && (row.kind !== prior.kind || instant(row.createdAt) !== instant(prior.createdAt) ||
        (prior.runId && prior.runId !== row.runId))) invalid()
    validateExecution(row.kind, prior?.execution ?? null, row.execution, true)
    if (['running', 'ended', 'aborted'].includes(row.execution) !== Boolean(row.runId)) invalid()
    if (row.runId) {
      const owner = runs.get(row.runId)
      if (owner && owner !== row.recordId) invalid()
      runs.set(row.runId, row.recordId)
    }
    // Restore and undo can change editable fields, never reorder, edit or
    // remove an append-only event. Only new suffixes may introduce IDs.
    const prefix = prior?.events.length ?? 0
    if (prior && !isDeepStrictEqual(prior.events, row.events.slice(0, prefix))) invalid()
    for (const event of row.events.slice(prefix)) {
      if (events.has(event.id)) invalid()
      events.add(event.id)
    }
    previous.set(row.recordId, row)
  }
  return runs.size
}

// Call only with pinned revisions already authorized and redacted for this
// export, including free text. This function has no way to grant access.
export function projectProcess(
  selection: Selection, rows: ReadonlyMap<string, RecordDetail>, sources: readonly SourceDetail[],
): ProcessSnapshot {
  const cutoff = instant(selection.asOf)
  const byVersion = indexSources(sources, cutoff)
  const gaps = new Set<string>()
  const todos = new Set<string>()
  const numbers = new Map<string, string>()
  const records: ProcessRecord[] = []

  function evidence({ sourceId, version, locator }: SourceRef): Evidence {
    const detail = byVersion.get(sourceId + '/' + version)
    if (!detail) invalid() // Never substitute the current revision for an unavailable selection.
    const { source } = detail
    if (locator) validateLocator(source, locator)
    const code = numbers.get(sourceId) ?? 'S-' + String(numbers.size + 1).padStart(2, '0')
    numbers.set(sourceId, code)
    const ref = { code, version, ...(locator ? { location: location(locator) } : {}) }
    if (source.kind === 'external') return { ...ref, status: 'external' }
    if (source.kind === 'text') {
      // Excerpt only the explicitly referenced code points. No implicit full text.
      let excerpt = ''
      if (locator?.kind === 'text') {
        let i = 0
        for (const point of source.text) {
          if (i >= locator.end) break
          if (i++ >= locator.start) excerpt += point
        }
      }
      return { ...ref, status: 'text', ...(excerpt.trim() ? { excerpt } : {}) }
    }
    const page = locator && 'page' in locator ? source.files[locator.page - 1] : undefined
    const missing = page ? detail.pending.has(page.localFileId) : detail.pending.size > 0
    if (missing) gaps.add(`${code} v${version} 有原件未核实`)
    return { ...ref, status: missing ? 'missing' : 'unselected' }
  }

  for (const [code, row] of rows) {
    if (!displayCode.test(code) || !validRow(row)) invalid()
    const created = instant(row.createdAt)
    const modified = instant(row.modifiedAt)
    if (modified > cutoff || created > modified) invalid()
    validateOccurred(row.occurred)
    if (row.occurred.precision === 'unknown') gaps.add(code + ' 发生日期未知')
    if (row.sections.todo?.trim()) todos.add(code + ' ' + row.sections.todo)
    records.push({
      code, version: row.version, kind: row.kind, execution: row.execution,
      occurred: row.occurred, body: row.body, sections: row.sections,
      evidence: row.sourceRefs.map(evidence),
      events: row.events.map((event, i) => {
        const recorded = instant(event.recordedAt)
        if (recorded < created || recorded > modified) invalid()
        validateOccurred(event.occurred)
        if (event.occurred.precision === 'unknown') gaps.add(`${code} 第 ${i + 1} 条事件日期未知`)
        return {
          kind: event.kind, occurred: event.occurred, body: event.body,
          evidence: (event.sourceRefs ?? []).map(evidence),
        }
      }),
    })
  }

  if (selection.scope === 'workflow') {
    if (!displayCode.test(selection.code) || !Number.isSafeInteger(selection.version)) invalid()
    for (const [i, step] of selection.steps.entries()) {
      if (step.state === 'planned' || step.state === 'running') todos.add(`第 ${i + 1} 步 ${step.next ?? step.action}`)
      if ((step.state === 'aborted' || step.state === 'skipped') && !step.reason?.trim()) {
        gaps.add(`第 ${i + 1} 步原因待补`)
      }
    }
  } else if (selection.scope !== 'record' || records.length !== 1) invalid()

  const common = {
    title: selection.title, asOf: selection.asOf, gaps: [...gaps], todos: [...todos], distinctRunCount: verifyHistory(rows),
  }
  const result = structuredClone(selection.scope === 'record'
    ? { ...common, scope: 'record', record: records[0] }
    : { ...common, scope: 'workflow', code: selection.code, version: selection.version,
        question: selection.question, steps: selection.steps, records })
  if (!isProcessSnapshot(result)) invalid()
  return result
}

// The caller authorizes the selected workflow revision and each record and
// source in one space. Never resolve a missing pin to the live record head.
export function projectPinnedWorkflow(
  flow: WorkflowDetail, committedAt: string, asOf: string,
  revisions: readonly RecordDetail[], sources: readonly SourceDetail[],
): Extract<ProcessSnapshot, { scope: 'workflow' }> {
  const cutoff = instant(committedAt)
  if (!isWorkflowDetail(flow) || cutoff > instant(asOf)) invalid()
  for (const source of sources) {
    if (!validSource(source) || instant(source.createdAt) > cutoff) invalid()
  }
  const byPin = new Map<string, RecordDetail>()
  for (const row of revisions) {
    if (!validRow(row) || instant(row.modifiedAt) > cutoff) invalid()
    const key = row.recordId + '/' + row.version
    if (byPin.has(key)) invalid()
    byPin.set(key, row)
  }

  // One export-local label per revision, independent of query and step order.
  const rows = new Map<string, RecordDetail>()
  const codes = new Map<string, string>()
  for (const key of [...byPin.keys()].sort()) {
    const code = 'R-' + String(rows.size + 1).padStart(2, '0')
    rows.set(code, byPin.get(key)!)
    codes.set(key, code)
  }
  const steps = flow.steps.map(({ id: _id, order: _order, recordRefs, ...fields }) => ({
    ...fields, records: recordRefs.map(ref => codes.get(ref.recordId + '/' + ref.version) ?? invalid()),
  }))
  const result = projectProcess({
    scope: 'workflow', title: flow.title, question: flow.question, code: flow.code,
    version: flow.version, steps, asOf,
  }, rows, sources)
  if (result.scope !== 'workflow') invalid()
  // Keep the author's ordering and intentional repetitions. Add only new
  // facts derived from the pinned records and evidence.
  const append = (authored: string[], derived: readonly string[]) => {
    const present = new Set(authored)
    return [...authored, ...derived.filter(line => !present.has(line))]
  }
  return { ...result, gaps: append(flow.gaps, result.gaps), todos: append(flow.todos, result.todos) }
}
