import { isDeepStrictEqual } from 'node:util'
import type { RecordCommand, RecordDetail, RecordReceipt, SourceRef, Undo } from '../../../contracts/records.ts'
import { createHash } from 'node:crypto'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import { coversReferences, inverseBindings } from '../fields/bindings.ts'
import { hasRejectionPins, rejectionPins } from './rejection-dependencies.ts'
import { hasReportHistory, reportRevisionRefs } from './report-dependencies.ts'
import { advance, baseline, commit, create, invalid, missing, stale, type Context, type Access } from './store.ts'

function unique(refs: SourceRef[]) {
  return refs.filter((ref, i) => !refs.slice(0, i).some(old => isDeepStrictEqual(old, ref)))
}

export async function organize(ctx: Context, input: RecordCommand) {
  const { targets, action, reason, sourceRefs = [], parts } = input
  const ids = targets.map(t => t.id)
  if (new Set(ids).size !== ids.length || (action !== 'split' && parts) ||
    (action !== 'reference' && sourceRefs.length)) throw invalid()
  const rows = new Map<string, RecordDetail>()
  for (const target of [...targets].sort((a, b) => a.id.localeCompare(b.id))) {
    rows.set(target.id, await baseline(ctx.db, target.id, target.baseVersion))
  }
  const first = rows.get(ids[0]!)!
  const receipts: RecordReceipt[] = []
  if (action === 'merge') {
    if (!reason?.trim() || ids.length < 2) throw invalid()
    // Logical grouping leaves both original records, runs and all previously cited versions intact.
    for (const current of rows.values()) {
      if (current.mergedInto || current.mergedIds.length) throw stale()
      const next = advance(current)
      if (current.recordId === first.recordId) next.mergedIds = ids.slice(1)
      else next.mergedInto = first.recordId
      receipts.push(await commit(ctx, current, next, { action, reason }))
    }
  } else if (action === 'split') {
    if (ids.length !== 1 || !parts?.length) throw invalid()
    const next = advance(first)
    next.filing = 'partial'
    // Keep the complete source on the parent, including ranges not yet assigned.
    receipts.push(await commit(ctx, first, next, { action, reason }))
    for (const part of parts) {
      if (!part.sourceRefs?.length || part.sourceRefs.some(ref => !first.sourceRefs.some(original => contains(original, ref)))) throw invalid()
      receipts.push(await create(ctx, {
        ...part, relatedIds: [...new Set([...(part.relatedIds ?? []), first.recordId])],
      }, action, reason))
    }
  } else {
    if (action === 'reference' && !sourceRefs.length) throw invalid()
    for (const current of rows.values()) {
      const next = advance(current)
      if (action === 'archive') next.filing = 'archived'
      else next.sourceRefs = unique([...next.sourceRefs, ...sourceRefs])
      receipts.push(await commit(ctx, current, next, { action, reason }))
    }
  }
  return { items: receipts }
}

function contains(parent: SourceRef, child: SourceRef) {
  if (parent.sourceId !== child.sourceId || parent.version !== child.version) return false
  const a = parent.locator, b = child.locator
  if (!a) return true
  if (!b) return false
  switch (a.kind) {
    case 'text': return b.kind === 'text' && a.start <= b.start && b.end <= a.end
    case 'cell': return isDeepStrictEqual(a, b)
    case 'page': return (b.kind === 'page' || b.kind === 'region') && a.page === b.page
    case 'region': return b.kind === 'region' && a.page === b.page && a.x <= b.x && a.y <= b.y
      && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h
  }
}

const fields = ['body', 'sections', 'sourceRefs', 'relatedIds', 'occurred', 'filing'] as const

export async function restoreRevision(ctx: Context, revisionId: string, input: Pick<Undo, 'baseVersion' | 'reason'>) {
  if (!input.reason.trim()) throw invalid()
  const { rows: [row] } = await ctx.db.query<{ snapshot: RecordDetail }>(
    'SELECT snapshot FROM revisions WHERE id=$1', [revisionId])
  if (!row) throw missing()
  const current = await baseline(ctx.db, row.snapshot.recordId, input.baseVersion)
  const next = advance(current)
  // Restore editable content only. Execution, appended events and group membership have their own history.
  for (const key of fields) Object.assign(next, { [key]: row.snapshot[key] })
  return commit(ctx, current, next, { action: 'restore', reason: input.reason, restores: revisionId })
}

type RevisionRow = {
  originalFields: RecordBindings | null, currentFields: RecordBindings | null, beforeFields: RecordBindings | null,
  id: string, action: string, snapshot: RecordDetail, current: RecordDetail, before: RecordDetail | null,
  undone: boolean, trashed: boolean
}

function inverse(row: RevisionRow, dependent: boolean) {
  const { snapshot: original, before, current } = row
  if (row.undone || row.action === 'undo' || row.action === 'compensate') return 'ALREADY_REVERSED'
  const next = advance(current)
  if (row.action === 'merge') {
    if (current.mergedInto !== original.mergedInto || !isDeepStrictEqual(current.mergedIds, original.mergedIds)) {
      return 'MEMBERSHIP_CHANGED'
    }
    next.mergedInto = null
    next.mergedIds = []
  } else if (!before) {
    if (current.runId) return 'EXECUTION_RECORDED'
    if (dependent) return 'DEPENDENT_CREATION'
    next.filing = 'archived'
  } else {
    if (before.execution !== original.execution) return 'EXECUTION_CHANGED'
    if (before.events.length !== original.events.length) return 'EVENT_RECORDED'
    for (const key of fields) {
      if (isDeepStrictEqual(before[key], original[key])) continue
      if (!isDeepStrictEqual(current[key], original[key])) return 'FIELD_CHANGED'
      Object.assign(next, { [key]: before[key] })
    }
  }
  return next
}

export async function impact(ctx: Access, revisionId: string) {
  const { rows: group } = await ctx.db.query<RevisionRow>(`SELECT r.id,r.action,r.snapshot,is_trashed('record',c.id) AS trashed,
    r.field_bindings AS "originalFields", h.field_bindings AS "currentFields", p.field_bindings AS "beforeFields",
    c.snapshot AS current,p.snapshot AS before, EXISTS(SELECT 1 FROM revisions u WHERE u.undoes=r.id) AS undone
    FROM revisions r JOIN records c ON (c.space_id,c.id)=(r.space_id,r.record_id)
    JOIN revisions h ON (h.space_id,h.id)=(c.space_id,c.revision_id)
    LEFT JOIN revisions p ON (p.space_id,p.record_id,p.version)=(r.space_id,r.record_id,r.version-1)
    WHERE r.operation_id=(SELECT operation_id FROM revisions WHERE id=$1) ORDER BY r.record_id`, [revisionId])
  // Filtering the JOIN would silently undo only part of a split or merge.
  if (!group.length || group.some(row => row.trashed)) throw missing()
  const recordIds = group.map(r => r.snapshot.recordId)
  const { rows: links } = await ctx.db.query<{ id: string, version: number, trashed: boolean }>(`
    SELECT DISTINCT r.id,r.version,is_trashed('record',r.id) AS trashed
    FROM records r JOIN record_links l ON r.space_id=l.space_id AND r.revision_id=l.revision_id
    WHERE l.target_id=ANY($1::uuid[]) AND NOT r.id=ANY($1::uuid[]) ORDER BY r.id`, [recordIds])
  const later = group.filter(r => r.current.version !== r.snapshot.version).map(r => r.current.recordId)
  // Keep report identities private. A new edition invalidates the previous
  // impact token, but never changes which source revision it depends on.
  const reports = await hasReportHistory(ctx.db) ? `
    UNION ALL SELECT DISTINCT v.operation_id FROM report_revisions v
      JOIN (${reportRevisionRefs}) p USING(space_id,report_id)
      WHERE v.space_id=current_space() AND p.revision_id=ANY($1::uuid[])` : ''
  // Both decisions affect the consent digest. Neither operation identifier,
  // nor the human reason or the model origin, belongs in public references.
  const rejections = await hasRejectionPins(ctx.db) ? `
    UNION ALL SELECT e.id FROM (${rejectionPins}) d
      JOIN revisions v ON (v.space_id,v.record_id,v.version)=(d.space_id,d.record_id,d.version)
      LEFT JOIN review_rejection_undos u ON (u.space_id,u.rejection_id)=(d.space_id,d.id)
      CROSS JOIN LATERAL (VALUES (d.operation_id),(u.operation_id)) AS e(id)
      WHERE v.id=ANY($1::uuid[]) AND e.id IS NOT NULL` : ''
  const { rows: uses } = await ctx.db.query<{ event_id: string }>(`SELECT event_id FROM run_samples
    WHERE space_id=current_space() AND revision_id=ANY($1::uuid[])
    UNION ALL SELECT measurement_id FROM measurements WHERE space_id=current_space() AND revision_id=ANY($1::uuid[])
      AND NOT is_trashed('measurement',measurement_id)
    UNION ALL SELECT a.operation_id FROM analysis_events a JOIN analysis_inputs i USING(space_id,analysis_id)
      WHERE i.space_id=current_space() AND i.revision_id=ANY($1::uuid[])${reports}${rejections}
    ORDER BY event_id`, [group.map(row => row.id)])
  const dependent = later.length > 0 || links.length > 0 || uses.length > 0
  const targets = group.map(r => ({ id: r.current.recordId, baseVersion: r.current.version }))
  const bindings = group.map(row => row.before
    ? inverseBindings(row.currentFields, row.originalFields, row.beforeFields) : row.currentFields)
  const changes = group.map((row, i) => {
    const next = inverse(row, dependent)
    if (typeof next === 'string') return next
    const fields = bindings[i]
    if (fields === undefined || (fields && !coversReferences(fields, next))) return 'FIELD_CHANGED'
    return next
  })
  const blocked = changes.find(item => typeof item === 'string') ?? null
  const preview = createHash('sha256').update(JSON.stringify([revisionId, targets, links, blocked, ...uses])).digest('hex')
  const summary = {
    // Hidden references still affect the preview and dependency checks above.
    targets, references: links.filter(link => !link.trashed).map(link => link.id), later, preview, blocked,
    compensationRequired: !blocked && dependent,
  }
  return { group, changes, bindings, summary }
}

export async function undoRevision(ctx: Context, revisionId: string, input: Undo) {
  if (!input.reason.trim()) throw invalid()
  const { group, changes, bindings, summary } = await impact(ctx, revisionId)
  const selected = group.find(r => r.id === revisionId)!
  await baseline(ctx.db, selected.snapshot.recordId, input.baseVersion)
  if (summary.blocked || input.preview !== summary.preview ||
      (summary.compensationRequired && !input.confirmCompensation)) throw stale(summary)
  const items: RecordReceipt[] = []
  for (const [index, row] of group.entries()) {
    const next = changes[index]!
    if (typeof next === 'string') throw stale(summary)
    items.push(await commit(ctx, row.current, next, {
      action: summary.compensationRequired ? 'compensate' : 'undo', reason: input.reason, undoes: row.id,
      bindings: bindings[index],
    }))
  }
  return { ...summary, items }
}
