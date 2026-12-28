import type { HandoffSelection } from '../../../../contracts/handoff-export.ts'
export { handoffSelection, type HandoffSelection } from '../../../../contracts/handoff-export.ts'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import { exportableMethod } from '../../../../contracts/workflow-method.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import { invalid, missing } from '../../records/store.ts'

export const recordKey = (row: { recordId: string, version: number }) => row.recordId + '/' + row.version
export const sourceKey = (row: Pick<SourceRef, 'sourceId' | 'version'>) => row.sourceId + '/' + row.version
export const refsOf = (row: RecordDetail) => [...row.sourceRefs, ...row.events.flatMap(e => e.sourceRefs ?? [])]
export const label = (prefix: string, index: number) => prefix + '-' + String(index).padStart(2, '0')

// Match projectPinnedWorkflow's full revision order and projectProcess's
// first-use source numbering, even when a later cut removes the first use.
function catalog(rows: RecordDetail[]) {
  const records = new Map<string, RecordDetail>()
  const sources = new Map<string, string>()
  const versions = new Map<string, string>()
  for (const row of rows) {
    records.set(label('R', records.size + 1), row)
    for (const ref of refsOf(row)) {
      const code = sources.get(ref.sourceId) ?? label('S', sources.size + 1)
      sources.set(ref.sourceId, code)
      versions.set(code + '/' + ref.version, sourceKey(ref))
    }
  }
  return { records, sources, versions }
}

export function selectScope(flow: WorkflowDetail, rows: RecordDetail[], choice: HandoffSelection) {
  const { records, sources, versions } = catalog(rows)
  const dropped = new Set<string>(), events = new Set<string>(), excludedSources = new Set<string>()
  const privateRecords = new Set<string>()
  const discussions = [...records].filter(([, row]) => row.kind === 'discussion').map(([code]) => code)
  for (const code of choice.excludeRefs ?? discussions) {
    const row = records.get(code)
    if (row?.kind !== 'discussion') throw invalid()
    dropped.add(recordKey(row))
    privateRecords.add(row.recordId)
  }
  // Events are append-only. Excluding an event on one revision must remove
  // the same event on every other retained revision of that record.
  for (const { record, order } of choice.excludeEvents ?? []) {
    const event = records.get(record)?.events[order - 1]
    if (!event) throw invalid()
    events.add(event.id)
  }
  for (const { code, version } of choice.excludeSources ?? []) {
    const key = versions.get(code + '/' + version)
    if (!key) throw invalid()
    excludedSources.add(key)
  }
  const include = (ref: SourceRef) => !excludedSources.has(sourceKey(ref))
  const affected = new Set<string>(), hideAction = new Set<string>()
  if (excludedSources.size) for (const row of rows) {
    if (!refsOf(row).some(ref => !include(ref))) continue
    const key = recordKey(row)
    affected.add(key)
    // A review (or its undo) can be named in the action alone. As in
    // field-evidence, it needs precise record pins from distinct originals.
    // Check the uncut revision, even after K7 where receipts may be absent.
    const precise = row.sourceRefs.filter(({ locator }) => locator && locator.kind !== 'cell')
    const removed = precise.find(ref => !include(ref))
    const noneRetained = row.sourceRefs.length > 0 && !row.sourceRefs.some(include)
    if (noneRetained || (removed && precise.some(ref => ref.sourceId !== removed.sourceId))) {
      hideAction.add(key)
    }
  }
  const selected = choice.steps && new Set(choice.steps)
  if (choice.steps?.some(order => order > flow.steps.length)) throw invalid()
  const keep = new Set<string>()
  const oldOrders: number[] = []
  const positions = new Map<number, number>()
  const mixed = new Map<number, { optional?: boolean }>()
  const steps: WorkflowDetail['steps'] = []
  for (const step of flow.steps) {
    if (selected && !selected.has(step.order)) continue
    const recordRefs = step.recordRefs.filter(ref => !dropped.has(recordKey(ref)))
    if (step.recordRefs.length && !recordRefs.length) continue
    // A later discussion revision inherits the earlier events. Conflicting
    // choices for one discussion would silently republish excluded content.
    for (const ref of recordRefs) {
      if (privateRecords.has(ref.recordId)) throw invalid()
      keep.add(recordKey(ref))
    }
    const order = steps.length + 1
    positions.set(step.order, order)
    oldOrders.push(step.order)
    // Preserve ordinary action-only link captions. Explanations and graph
    // roles cannot be attributed to just the remaining evidence of a step.
    const roles = flow.graph?.[step.order - 1]
    const explains = step.decision || step.reason || step.next || step.input || step.parameters || step.output ||
      roles?.inputs?.length || roles?.outputs?.length
    const cut = explains ? affected : hideAction
    const droppedDiscussion = recordRefs.length !== step.recordRefs.length
    if (droppedDiscussion || recordRefs.some(ref => cut.has(recordKey(ref)))) {
      // A source-only cut does not change whether the step was optional.
      mixed.set(step.order, !droppedDiscussion && roles?.optional !== undefined ? { optional: roles.optional } : {})
      steps.push({ id: step.id, order, action: '仅展示所选记录', state: step.state, recordRefs })
    } else steps.push({ ...step, order, recordRefs })
  }
  if (!steps.length) throw invalid()
  const graph = flow.graph && oldOrders.map(old => {
    const { dependsOn, retryOf, ...roles } = flow.graph![old - 1]!
    const retry = retryOf && positions.get(retryOf)
    return {
      ...(mixed.get(old) ?? roles),
      dependsOn: dependsOn.flatMap(n => positions.get(n) ?? []),
      ...(retry ? { retryOf: retry } : {}),
    }
  })
  const partial = steps.length !== flow.steps.length || mixed.size > 0 || events.size > 0 || excludedSources.size > 0
  // Free text at workflow level cannot be attributed to the retained subset.
  // Never carry the private method binding or decorate actions with old ordinals.
  const cropped: WorkflowDetail = {
    workflowId: flow.workflowId, code: flow.code, version: flow.version, steps, ...(graph && { graph }),
    title: partial ? '工作流选段 ' + flow.code : flow.title,
    question: partial ? '选段未附完整研究问题' : flow.question,
    gaps: partial ? ['仅列所选范围内的步骤和依据，未列全部依赖与全局说明。'] : flow.gaps,
    todos: partial ? [] : flow.todos,
  }
  const retained = [...records].flatMap(([selectionCode, row]) => {
    if (!keep.has(recordKey(row))) return []
    const revision: RecordDetail = {
      ...row, sourceRefs: row.sourceRefs.filter(include),
      events: row.events.filter(e => !events.has(e.id)).map(e => e.sourceRefs
        ? { ...e, sourceRefs: e.sourceRefs.filter(include) } : e),
    }
    return [{ selectionCode, revision }]
  })
  const method = choice.methodVersion === undefined ? undefined : flow.method?.snapshot
  if (choice.methodVersion !== undefined &&
      (!method || method.version !== choice.methodVersion || !exportableMethod(method))) throw missing()
  return { cropped, retained, oldOrders, sources, method }
}
