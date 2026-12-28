import { isDeepStrictEqual as same } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { recordBindings, type RecordBindings } from '../../../contracts/record-bindings.ts'
import { inverseBindings, mapBindings } from '../fields/bindings.ts'
import { recordDetail, type RecordDetail, type SourceRef } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { validateExecution, validateLocator, validateOccurred } from '../records/validation.ts'
import { checkReferenceGroup, includesPart } from './restore-commands.ts'
import type { planRestoreIds } from './restore-ids.ts'

type Plan = ReturnType<typeof planRestoreIds>
const pointer = T.Union([id, T.Null()])
const revision = T.Object({
  operationId: id, authorId: id, createdAt: T.String(), reason: T.Union([T.String(), T.Null()]),
  undoes: pointer, restores: pointer, action: T.String(), snapshot: recordDetail,
  evidence: recordDetail.properties.sourceRefs,
  bindings: T.Optional(recordBindings),
}, { additionalProperties: false })
export type BackupRevision = Static<typeof revision>
const actions = new Set(['create', 'edit', 'event', 'reference', 'archive', 'merge', 'split', 'undo', 'compensate', 'restore'])
const reversals = new Set(['undo', 'compensate'])
function invalid(): never { throw new Error('INVALID_RESTORE_RECORDS') }

// Caller holds the authenticated account lock for the whole inventory.
// The archive contains operation grouping, never the operation payloads or receipts.
export async function readBackupRecords(db: PoolClient) {
  const { rows } = await db.query<{ snapshot: RecordDetail }>(
    'SELECT snapshot FROM records WHERE space_id=current_space() ORDER BY id')
  const history = await db.query<Omit<BackupRevision, 'bindings'> & { bindings: RecordBindings | null }>(`SELECT
    r.operation_id AS "operationId", r.author_id AS "authorId", to_char(r.created_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
    r.reason, r.undoes, r.restores, r.action, r.snapshot, r.field_bindings AS bindings,
    coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sourceId',s.source_id,
      'version',s.source_version,'locator',s.locator)) ORDER BY s.position)
      FROM record_sources s WHERE s.space_id=r.space_id AND s.revision_id=r.id
      AND s.usage='evidence'),'[]') AS evidence
    FROM revisions r WHERE r.space_id=current_space() ORDER BY r.record_id,r.version`)
  return {
    heads: rows.map(row => row.snapshot),
    revisions: history.rows.map(({ bindings, ...row }): BackupRevision => bindings ? { ...row, bindings } : row),
  }
}

function checkText(value: unknown) {
  if (typeof value === 'string' && /[\u0000\ud800-\udfff]/u.test(value)) invalid()
  if (value && typeof value === 'object') for (const field of Object.values(value)) checkText(field)
}
function timestamp(value: string) {
  if (value.startsWith('0000-') || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) invalid()
}

function checkTransition(row: BackupRevision, prior: RecordDetail | undefined,
  events: Set<string>, runs: Set<string>) {
  const cur = row.snapshot
  if (cur.version !== (prior?.version ?? 0) + 1 || !actions.has(row.action)) invalid()
  if (prior ? row.action === 'create' || cur.kind !== prior.kind || cur.createdAt !== prior.createdAt :
    row.action !== 'create' && row.action !== 'split') invalid()
  timestamp(cur.createdAt)
  timestamp(cur.modifiedAt)
  timestamp(row.createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z'))
  if (row.reason !== null && (!row.reason.length || [...row.reason].length > 4096)) invalid()
  if (['merge', 'restore', 'undo', 'compensate'].includes(row.action) && !row.reason?.trim()) invalid()
  if (row.evidence.length && !['edit', 'event'].includes(row.action)) invalid()
  validateOccurred(cur.occurred)
  validateExecution(cur.kind, prior?.execution ?? null, cur.execution, true)
  if (Boolean(cur.runId) !== ['running', 'ended', 'aborted'].includes(cur.execution)) invalid()
  if (prior?.runId && cur.runId !== prior.runId) invalid()
  if (cur.runId && !prior?.runId) {
    if (runs.has(cur.runId)) invalid()
    runs.add(cur.runId)
  }
  const before = prior?.events ?? []
  if (cur.events.length !== before.length + Number(row.action === 'event') ||
      !before.every((event, i) => same(event, cur.events[i]))) invalid()
  if (row.action === 'event') {
    const added = cur.events[before.length]!
    if (events.has(added.id) || added.recordedAt !== cur.modifiedAt) invalid()
    events.add(added.id)
    validateOccurred(added.occurred)
  }
  if (cur.relatedIds.includes(cur.recordId) || cur.mergedInto === cur.recordId ||
      cur.mergedIds.includes(cur.recordId) || (cur.mergedInto && cur.mergedIds.length)) invalid()
}

const editable = ['body', 'sections', 'sourceRefs', 'relatedIds', 'occurred', 'filing'] as const

function checkContent(row: BackupRevision, prior: RecordDetail | undefined, target: BackupRevision | undefined,
  previous: Map<string, RecordDetail>) {
  const { action, snapshot: cur } = row
  if (!prior) {
    if (cur.modifiedAt !== cur.createdAt) invalid()
    return
  }
  if (action === 'edit' || action === 'event') {
    if (Object.keys(prior.sections).some(key => !Object.hasOwn(cur.sections, key))) invalid()
    return
  }
  if (cur.execution !== prior.execution) invalid()
  const original = target?.snapshot
  const before = original && previous.get(original.revisionId)
  if (row.undoes && original) {
    if (action === 'undo' && prior.revisionId !== original.revisionId) invalid()
    if (before ? before.execution !== original.execution || before.events.length !== original.events.length :
      prior.runId || action === 'compensate') invalid()
  }
  for (const field of editable) {
    let expected = prior[field]
    if (row.restores) expected = original![field]
    if (action === 'archive' && field === 'filing') expected = 'archived'
    if (action === 'split' && field === 'filing') expected = 'partial'
    if (action === 'reference' && field === 'sourceRefs') {
      if (!same(cur.sourceRefs.slice(0, prior.sourceRefs.length), prior.sourceRefs)) invalid()
      continue
    }
    if (row.undoes && original) {
      if (!before && field === 'filing') expected = 'archived'
      if (before && !same(before[field], original[field])) {
        if (!same(prior[field], original[field])) invalid()
        expected = before[field]
      }
    }
    if (!same(cur[field], expected)) invalid()
  }
}

function checkGroups(groups: Map<string, BackupRevision[]>, byId: Map<string, BackupRevision>,
  previous: Map<string, RecordDetail>) {
  for (const rows of groups.values()) {
    const { action, authorId, reason } = rows[0]!
    if (rows.some(r => r.action !== action || r.authorId !== authorId || r.reason !== reason ||
        r.createdAt !== rows[0]!.createdAt) ||
        new Set(rows.map(r => r.snapshot.recordId)).size !== rows.length) invalid()
    if (['create', 'edit', 'event', 'restore'].includes(action) && rows.length !== 1) invalid()
    if (action === 'reference') checkReferenceGroup(rows, previous)
    if (action === 'split') {
      const parents = rows.filter(r => r.snapshot.version > 1)
      if (parents.length !== 1 || rows.length < 2) invalid()
      const parent = parents[0]!.snapshot
      if (parent.filing !== 'partial' || rows.some(({ snapshot: s }) => s !== parent &&
          (!s.relatedIds.includes(parent.recordId) || !s.sourceRefs.length ||
            s.sourceRefs.some(ref => !parent.sourceRefs.some(p => includesPart(p, ref)))))) invalid()
    }
    if (action === 'merge') {
      const leaders = rows.filter(r => r.snapshot.mergedIds.length)
      if (leaders.length !== 1 || rows.length < 2) invalid()
      const leader = leaders[0]!.snapshot
      const members = new Set(leader.mergedIds)
      if (members.size !== rows.length - 1 || rows.some(({ snapshot: s }) => s !== leader &&
          (!members.has(s.recordId) || s.mergedInto !== leader.recordId))) invalid()
    }
    if (reversals.has(action)) {
      const original = byId.get(rows[0]!.undoes!)!.operationId
      if (groups.get(original)!.length !== rows.length ||
          rows.some(r => byId.get(r.undoes!)!.operationId !== original)) invalid()
    }
  }
}

function checkHistory(plan: Plan, heads: readonly RecordDetail[], history: BackupRevision[]) {
  if (heads.length !== plan.count('record') || history.length !== plan.count('revision')) invalid()
  const latest = new Map<string, RecordDetail>()
  const previous = new Map<string, RecordDetail>()
  const byId = new Map<string, BackupRevision>()
  const groups = new Map<string, BackupRevision[]>()
  const events = new Set<string>(), runs = new Set<string>(), undone = new Set<string>()
  for (const row of history) {
    const { snapshot: cur, action, undoes, restores } = row
    const prior = latest.get(cur.recordId)
    checkTransition(row, prior, events, runs)
    if (byId.has(cur.revisionId) || reversals.has(action) !== Boolean(undoes) ||
        (action === 'restore') !== Boolean(restores)) invalid()
    const target = byId.get(undoes ?? restores ?? '')
    if ((undoes || restores) && target?.snapshot.recordId !== cur.recordId) invalid()
    if (undoes) {
      if (undone.has(undoes) || reversals.has(target!.action)) invalid()
      undone.add(undoes)
    }
    if (action === 'merge') {
      if (prior?.mergedInto || prior?.mergedIds.length) invalid()
    } else if (undoes && target!.action === 'merge') {
      if (cur.mergedInto || cur.mergedIds.length || prior?.mergedInto !== target!.snapshot.mergedInto ||
          !same(prior?.mergedIds, target!.snapshot.mergedIds)) invalid()
    } else if ((prior?.mergedInto ?? null) !== cur.mergedInto || !same(prior?.mergedIds ?? [], cur.mergedIds)) invalid()
    checkContent(row, prior, target, previous)
    if (!prior && action === 'split' && row.bindings) invalid()
    if (prior && action === 'edit') {
      // The two K3 edits are disjoint. A body or execution change may
      // not silently introduce, drop or rewrite a field value.
      if (!same(byId.get(prior.revisionId)!.bindings, row.bindings) &&
        (!row.reason?.trim() || row.evidence.length || prior.execution !== cur.execution ||
          editable.some(key => !same(prior[key], cur[key])))) invalid()
    } else if (prior) {
      const fields = (snapshot: RecordDetail) => byId.get(snapshot.revisionId)!.bindings ?? null
      let expected: RecordBindings | null | undefined = fields(prior)
      if (restores) expected = target!.bindings ?? null
      if (undoes) {
        const before = previous.get(undoes)
        if (before) expected = inverseBindings(expected, target!.bindings ?? null, fields(before))
      }
      if (!same(expected, row.bindings ?? null)) invalid()
    }
    if (prior) previous.set(cur.revisionId, prior)
    latest.set(cur.recordId, cur)
    byId.set(cur.revisionId, row)
    const group = groups.get(row.operationId) ?? []
    group.push(row)
    groups.set(row.operationId, group)
  }
  checkGroups(groups, byId, previous)
  if (runs.size !== plan.count('run') || latest.size !== heads.length) invalid()
  for (const head of heads) {
    if (!same(latest.get(head.recordId), head) || !latest.delete(head.recordId)) invalid()
  }
}

// Only rewrite typed references. Never substitute a UUID inside the author's
// text, a quoted passage, an external path, or an explanation.
export function remapRecords(plan: Plan, heads: readonly RecordDetail[],
  revisions: readonly BackupRevision[], sources: readonly SourceDetail[]) {
  try {
    const pins = new Map(sources.map(s => [s.sourceId + '/' + s.version, s.source]))
    if (pins.size !== sources.length || !Array.isArray(heads) || !Array.isArray(revisions)) invalid()
    const history: BackupRevision[] = revisions.map(row => structuredClone(row))
    for (const row of history) {
      if (!Check(revision, row)) invalid()
      checkText(row)
    }
    history.sort(({ snapshot: a }, { snapshot: b }) =>
      a.recordId.localeCompare(b.recordId) || a.version - b.version)
    checkHistory(plan, heads, history)
    function ref(pin: SourceRef) {
      const source = pins.get(pin.sourceId + '/' + pin.version) ?? invalid()
      if (pin.locator) validateLocator(source, pin.locator)
      return { ...pin, sourceId: plan.remap('source', pin.sourceId) }
    }
    const record = (id: string) => plan.remap('record', id)
    const latest = new Map<string, RecordDetail>()
    for (const row of history) {
      row.authorId = plan.remap('actor', row.authorId)
      row.operationId = plan.privateId('operation', row.operationId)
      row.evidence = row.evidence.map(ref)
      if (row.bindings) row.bindings = mapBindings(row.bindings, (kind, id) =>
        kind === 'fieldVersion' ? plan.privateId(kind, id) : plan.remap(kind, id))
      if (row.undoes) row.undoes = plan.remap('revision', row.undoes)
      if (row.restores) row.restores = plan.remap('revision', row.restores)
      const cur = row.snapshot
      latest.set(cur.recordId, cur)
      cur.recordId = record(cur.recordId)
      cur.revisionId = plan.remap('revision', cur.revisionId)
      if (cur.runId) cur.runId = plan.remap('run', cur.runId)
      cur.relatedIds = cur.relatedIds.map(record)
      cur.mergedIds = cur.mergedIds.map(record)
      if (cur.mergedInto) cur.mergedInto = record(cur.mergedInto)
      cur.sourceRefs = cur.sourceRefs.map(ref)
      for (const event of cur.events) {
        event.id = plan.privateId('event', event.id)
        if (event.sourceRefs) event.sourceRefs = event.sourceRefs.map(ref)
      }
    }
    return { heads: heads.map(head => structuredClone(latest.get(head.recordId)!)), revisions: history }
  } catch { invalid() }
}
