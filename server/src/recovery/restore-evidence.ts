import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { textParent, type TextParent } from '../../../contracts/core.ts'
import type { SourceRef } from '../../../contracts/records.ts'
import { isRestoreEvidence, type RestoreEvidence, type RestoreSnapshot } from '../../../contracts/restore-snapshot.ts'
import { workflowEvidence } from '../exports/workflow-evidence.ts'
import { mapBindings } from '../fields/bindings.ts'
import { validateLocator } from '../records/validation.ts'
import { mapReportTargets } from '../reports/history-pins.ts'
import { mapAnalysis } from './restore-analyses.ts'
import { mapMeasurement } from './restore-measurements.ts'
import { mapSampleEvent } from './restore-samples.ts'
import { sampleInputs } from '../lineage/samples.ts'
import type { Inventory } from './recovery-inventory.ts'
import type { planRestoreIds } from './restore-ids.ts'

type Plan = ReturnType<typeof planRestoreIds>
type Side = 'before' | 'after'
type Entity = RestoreSnapshot['objects'][number]
type Kind = Entity['kind'] | 'file'
type Link = RestoreSnapshot['links'][number]

function invalid(): never { throw new Error('INVALID_RESTORE_EVIDENCE') }

// PostgreSQL JSONB can reorder keys. Only array positions are significant.
function hash(payload: unknown) {
  return createHash('sha256').update(JSON.stringify(payload, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
  })).digest('hex')
}

type PrivateLabel = 'event' | 'operation' | 'fieldVersion' | 'batch' | 'batchRow'
function privateLabels(plan: Plan, before: Inventory) {
  const maps = { before: new Map<string, number>(), after: new Map<string, number>() }
  function keyOf(kind: PrivateLabel, id: string, batchId?: string) {
    return kind + '/' + (batchId === undefined ? '' : batchId + '/') + id
  }
  function add(kind: PrivateLabel, id: string, batchId?: string) {
    const key = keyOf(kind, id, batchId)
    if (maps.before.has(key)) return
    const n = maps.before.size + 1
    maps.before.set(key, n)
    // Restored row UUIDs are unique across the plan. Resolve the row and
    // its parent separately so a changed parent yields a digest discrepancy
    // instead of hiding it behind a missing composite label.
    maps.after.set(keyOf(kind, plan.privateId(kind, id, batchId)), n)
  }
  for (const row of before.records.revisions) add('operation', row.operationId)
  for (const head of before.records.heads) for (const event of head.events) add('event', event.id)
  for (const row of before.workflows) add('operation', row.operationId)
  for (const row of before.analysisEvents ?? []) add('operation', row.operationId)
  for (const row of before.measurements ?? []) add('operation', row.operationId)
  for (const row of before.templates ?? []) add('operation', row.operationId)
  for (const report of before.reports ?? []) {
    for (const row of report.revisions) add('operation', row.operationId)
  }
  for (const row of before.rejections ?? []) {
    add('event', row.rejectionId)
    add('operation', row.operationId)
    if (row.reversal) add('operation', row.reversal.operationId)
  }
  for (const row of [...(before.sampleEvents ?? []), ...(before.runSamples ?? [])]) {
    add('operation', row.operationId)
    add('event', row.snapshot.eventId)
  }
  for (const row of before.fields ?? []) {
    add('operation', row.operationId)
    add('fieldVersion', row.snapshot.fieldVersionId)
  }
  // Only the outer collection is unordered. Allocate labels once, on the
  // source side, so a different target UUID sort cannot change membership.
  for (const batch of (before.batches ?? []).toSorted((a, b) => a.batchId.localeCompare(b.batchId))) {
    add('batch', batch.batchId)
    for (const group of batch.groups) {
      add('operation', group.operationId)
      if (group.undoOperationId !== undefined) add('operation', group.undoOperationId)
      for (const row of group.rows) add('batchRow', row.rowId, batch.batchId)
    }
  }
  return (side: Side, kind: PrivateLabel, id: string, batchId?: string) =>
    maps[side].get(keyOf(kind, id, side === 'before' ? batchId : undefined)) ?? invalid()
}

// A batch is private provenance of its targets. Hash the complete ordered
// history once, then consume its digest at each target's creation version.
function batchDependencies(input: Inventory, side: Side, label: ReturnType<typeof privateLabels>,
  ref: (kind: Kind, id: string) => string) {
  const targets = new Map<string, string>()
  if (input.batches === undefined || input.batches.length === 0) return targets
  const batches = new Set<string>()
  const operations = new Set<string>()
  const events = new Set<string>()
  function unique(set: Set<string>, id: string) {
    if (set.has(id)) invalid()
    set.add(id)
  }
  // Independent runs and shared reading anchors cannot claim the same
  // creation. A run's author belongs to the creating revision, not its head.
  const origins = new Map<string, Inventory['records']['revisions'][number]>()
  for (const revision of input.records.revisions) {
    const { runId, version } = revision.snapshot
    if (!runId || version !== 1) continue
    if (origins.has(runId)) invalid()
    origins.set(runId, revision)
  }
  function origin(runId: string) {
    const row = origins.get(runId) ?? invalid()
    origins.delete(runId)
    return [ref('actor', row.authorId), label(side, 'operation', row.operationId),
      ref('record', row.snapshot.recordId), ref('revision', row.snapshot.revisionId)]
  }
  for (const { batchId, rowKind, readingRun, groups } of input.batches) {
    unique(batches, batchId)
    if (!groups.length || (rowKind === 'reading' ? !readingRun : readingRun !== undefined)) invalid()
    const anchor = readingRun ? [ref('record', readingRun.recordId), readingRun.version,
      ref('revision', readingRun.revisionId), ref('run', readingRun.runId), origin(readingRun.runId)] : null
    const kind = rowKind === 'reading' ? 'measurement' : rowKind
    const rowIds = new Set<string>()
    const members: string[] = []
    const history = Array.from(groups, ({ operationId, undoOperationId, rowCount, rows }) => {
      unique(operations, operationId)
      if (undoOperationId !== undefined) unique(operations, undoOperationId)
      if (!rows.length || rowCount !== rows.length) invalid()
      const pins = Array.from(rows, ({ rowId, targetId, childOperationId, useEventId }) => {
        unique(rowIds, rowId)
        unique(operations, childOperationId)
        if (useEventId !== undefined) {
          if (kind !== 'run') invalid()
          unique(events, useEventId)
        }
        members.push(kind + '/' + targetId)
        return [label(side, 'batchRow', rowId, batchId), ref(kind, targetId),
          label(side, 'operation', childOperationId), useEventId === undefined ? null : label(side, 'event', useEventId),
          kind === 'run' ? origin(targetId) : null]
      })
      // Preserve the original digest format for groups without compensation.
      const facts = [label(side, 'operation', operationId), rowCount, pins]
      return undoOperationId === undefined ? facts : [...facts, 'undo', label(side, 'operation', undoOperationId)]
    })
    const digest = hash([label(side, 'batch', batchId), rowKind, anchor, history])
    for (const key of members) {
      if (targets.has(key)) invalid()
      targets.set(key, digest)
    }
  }
  return targets
}

// Capture during the restore transaction, before any subsequent edits.
// This is the initial review list, not a check of present-day availability.
export async function readPendingExternal(db: PoolClient) {
  const { rows } = await db.query<{ sourceId: string, version: number }>(`SELECT
    v.source_id AS "sourceId", v.version FROM source_versions v JOIN space_authors a
      ON (v.space_id,v.author_id)=(a.space_id,a.id)
    WHERE v.space_id=current_space() AND v.source->>'kind'='external' AND a.account_id IS NULL
    ORDER BY v.source_id,v.version`)
  return rows
}

type Pending = readonly { sourceId: string, version: number }[]

// Each side is read independently, in arbitrary source order. Check every
// range, but scan each fixed parent text only once, up to the furthest end.
function parentRanges(input: Inventory) {
  // Unlike version()'s consumed membership map, visibility applies to all versions.
  const hidden = new Set((input.trash ?? []).filter(row => row.kind === 'source').map(row => row.objectId))
  const ranges = new Map<string, TextParent['locator']>()
  for (const { detail: { sourceId, source } } of input.sources.versions) {
    if (!Object.hasOwn(source, 'derivedFrom')) continue
    if (source.kind !== 'text') invalid()
    const parent = source.derivedFrom
    if (!Check(textParent, parent) || parent.sourceId === sourceId ||
        (hidden.has(parent.sourceId) && !hidden.has(sourceId)) || parent.locator.start >= parent.locator.end) invalid()
    const key = parent.sourceId + '/' + parent.version
    if ((ranges.get(key)?.end ?? 0) < parent.locator.end) ranges.set(key, parent.locator)
  }
  return ranges
}

function project(plan: Plan, side: Side, input: Inventory, label: ReturnType<typeof privateLabels>,
  pending: Pending): RestoreSnapshot {
  const checks = new Set(pending.map(p => p.sourceId + '/' + p.version))
  if (checks.size !== pending.length) invalid()
  const identify = plan[side]
  const ref = (kind: Kind, id: string) => identify(kind, id).ref
  const endpoint = (kind: Kind, id: string, version = 1) => ({ alias: identify(kind, id).alias, version })
  const objects = new Map<string, Entity>()
  const external: RestoreSnapshot['external'] = []
  const links: Link[] = []
  function link(from: Link['from'], to: Link['to'], relation: Link['relation'], position = 0) {
    links.push({ from, to, relation, position })
  }
  // Bind membership to the exact current version. Omit host-local handles
  // and leave digests of older inventories without trash unchanged.
  const trash = new Map((input.trash ?? []).map(row => [row.kind + '/' + row.objectId, row]))
  if (trash.size !== (input.trash?.length ?? 0)) invalid()
  const batches = batchDependencies(input, side, label, ref)
  function version(kind: Entity['kind'], id: string, current: number, n: number, payload: unknown) {
    const identity = identify(kind, id)
    const object = objects.get(identity.ref) ?? { ...identity, kind, current, versions: [] }
    if (object.current !== current) invalid()
    const key = kind + '/' + id
    const batch = n === 1 ? batches.get(key) : undefined
    if (batch !== undefined) {
      batches.delete(key)
      payload = [payload, 'batch', batch]
    }
    const membership = n === current ? trash.get(key) : undefined
    if (membership) {
      if (membership.version !== n) invalid()
      trash.delete(key)
      payload = [payload, 'trash', membership.deletedAt]
    }
    object.versions.push({ version: n, sha256: hash([kind, identity.ref, n, payload]) })
    objects.set(identity.ref, object)
  }
  const authors = new Map<string, string[]>()
  function author(from: Link['from'], id: string, provenance: unknown, position = 0) {
    const entries = authors.get(id) ?? []
    entries.push(hash(provenance))
    authors.set(id, entries)
    link(from, endpoint('actor', id), 'author', position)
    return ref('actor', id)
  }
  // Choosing a version records another decision on that version, not a new result.
  const analysisHeads = new Map<string, number>()
  const analysisAt = new Map<string, number>()
  const decisions = new Map<string, NonNullable<Inventory['analysisEvents']>>()
  for (const row of input.analysisEvents ?? []) {
    const event = row.snapshot
    if (event.action === 'revise') analysisHeads.set(event.analysisId, event.version)
    if (input.reports?.length) {
      analysisAt.set(event.analysisId + '/' + event.sequence, analysisHeads.get(event.analysisId) ?? invalid())
    }
    const key = event.analysisId + '/' + event.version
    const group = decisions.get(key) ?? []
    group.push(row)
    decisions.set(key, group)
  }
  for (const group of decisions.values()) {
    const e = group[0]!.snapshot
    if (e.action !== 'revise') invalid()
    const from = endpoint('analysis', e.analysisId, e.version)
    e.inputs.measurementIds.forEach((id, i) => link(from, endpoint('measurement', id), 'dependency', i))
    e.inputs.runs.forEach((r, i) => {
      link(from, endpoint('revision', r.revisionId), 'revision', i)
      link(from, endpoint('run', r.runId), 'dependency', e.inputs.measurementIds.length + i)
    })
    const history = group.map(({ authorId, operationId, committedAt, snapshot }, i) => [
      author(from, authorId, [ref('analysis', e.analysisId), e.version, snapshot.sequence], i),
      label(side, 'operation', operationId), committedAt, mapAnalysis(snapshot, ref),
    ])
    version('analysis', e.analysisId, analysisHeads.get(e.analysisId)!, e.version, history)
  }
  for (const { reportId, baseline, revisions } of input.reports ?? []) {
    // The first edition owns the ordered citations. Every later edition
    // commits to the same immutable facts without duplicating the link set.
    const base = endpoint('report', reportId)
    const digest = hash([baseline.snapshot, mapReportTargets(baseline.targets, ref)])
    for (const [i, pin] of baseline.targets.entries()) {
      if (pin.kind === 'analysis') {
        // A decision is not a new scientific revision. With no selection,
        // show only the dependency at the frozen prefix. The digest retains
        // the explicit null choice, never a later adoption.
        const latest = analysisAt.get(pin.analysisId + '/' + pin.sequence) ?? invalid()
        link(base, endpoint('analysis', pin.analysisId, pin.selectedVersion ?? latest), 'dependency', i)
      } else if (pin.kind === 'measurement') {
        link(base, endpoint('measurement', pin.measurementId), 'dependency', i)
      } else link(base, endpoint('record', pin.record.recordId, pin.record.version), 'dependency', i)
    }
    for (const row of revisions) {
      const from = endpoint('report', reportId, row.version)
      const writer = author(from, row.authorId, [ref('report', reportId), row.version])
      if (row.restores !== null) link(from, endpoint('report', reportId, row.restores), 'restore')
      version('report', reportId, revisions.length, row.version,
        [digest, row.body, row.restores, writer, label(side, 'operation', row.operationId), row.committedAt])
    }
  }
  for (const { snapshot: m, authorId, operationId, committedAt } of input.measurements ?? []) {
    const from = endpoint('measurement', m.measurementId)
    const writer = author(from, authorId, [ref('measurement', m.measurementId)])
    link(from, endpoint('revision', m.record.revisionId), 'revision')
    // Only a record executes a run. A measurement depends on that run.
    if (m.record.runId) link(from, endpoint('run', m.record.runId), 'dependency', 1)
    if (m.sample) link(from, endpoint('sample', m.sample.sampleId, m.sample.version), 'dependency')
    m.assets.forEach((a, i) => link(from, endpoint('source', a.sourceId, a.version), 'evidence', i))
    version('measurement', m.measurementId, 1, 1, [writer, label(side, 'operation', operationId), committedAt,
      mapMeasurement(m, ref, id => String(label(side, 'event', id)))])
  }
  const sampleHeads = new Map<string, number>()
  for (const { snapshot } of input.sampleEvents ?? []) {
    for (const row of snapshot.outputs) sampleHeads.set(row.sampleId, row.version)
  }
  for (const [index, { snapshot, authorId, operationId, committedAt }] of (input.sampleEvents ?? []).entries()) {
    const normalized = mapSampleEvent(snapshot, id => ref('sample', id), id => String(label(side, 'event', id)))
    const digest = hash([index, committedAt, label(side, 'operation', operationId), normalized])
    for (const [position, row] of snapshot.outputs.entries()) {
      const from = endpoint('sample', row.sampleId, row.version)
      const writer = author(from, authorId, [ref('sample', row.sampleId), row.version])
      sampleInputs(snapshot.command).forEach((pin, i) => {
        link(from, endpoint('sample', pin.sampleId, pin.version), 'derived', i)
      })
      if (snapshot.command.action === 'restore') {
        link(from, endpoint('sample', row.sampleId, snapshot.command.fromVersion), 'restore')
      }
      version('sample', row.sampleId, sampleHeads.get(row.sampleId)!, row.version, [writer, position, digest])
    }
  }
  const fieldHeads = new Map<string, number>()
  for (const { snapshot: f } of input.fields ?? []) {
    fieldHeads.set(f.fieldId, Math.max(f.version, fieldHeads.get(f.fieldId) ?? 0))
  }
  for (const { authorId, committedAt, operationId, snapshot: f } of input.fields ?? []) {
    const writer = author(endpoint('field', f.fieldId, f.version), authorId, [ref('field', f.fieldId), f.version])
    version('field', f.fieldId, fieldHeads.get(f.fieldId)!, f.version,
      [writer, committedAt, label(side, 'operation', operationId), label(side, 'fieldVersion', f.fieldVersionId), f.definition])
  }
  const templateHeads = new Map<string, number>()
  for (const { snapshot: t } of input.templates ?? []) {
    templateHeads.set(t.templateId, Math.max(t.version, templateHeads.get(t.templateId) ?? 0))
  }
  for (const { authorId, committedAt, operationId, snapshot: t } of input.templates ?? []) {
    const from = endpoint('template', t.templateId, t.version)
    const writer = author(from, authorId, [ref('template', t.templateId), t.version])
    const pins = t.pins.map((pin, position) => {
      link(from, endpoint('field', pin.fieldId, pin.version), 'member', position)
      return [pin.key, ref('field', pin.fieldId), pin.version, label(side, 'fieldVersion', pin.fieldVersionId)]
    })
    version('template', t.templateId, templateHeads.get(t.templateId)!, t.version,
      [writer, committedAt, label(side, 'operation', operationId), t.removed, t.content, pins])
  }
  const files = input.sources.files.map(({ fileId, bytes, sha256 }) => ({ ...identify('file', fileId), bytes, sha256 }))
  const sourceHeads = new Map(input.sources.heads.map(h => [h.sourceId, h]))
  if (sourceHeads.size !== input.sources.heads.length ||
      sourceHeads.size !== new Set(input.sources.versions.map(row => row.detail.sourceId)).size) invalid()
  const verified = new Map(input.sources.files.map(f => [f.fileId, f.verifiedAt]))
  const ranges = parentRanges(input)
  for (const { authorId, detail: d } of input.sources.versions) {
    const head = sourceHeads.get(d.sourceId) ?? invalid()
    const from = endpoint('source', d.sourceId, d.version)
    if (d.parentVersion) link(from, endpoint('source', d.sourceId, d.parentVersion), 'derived')
    const writer = author(from, authorId, [ref('source', d.sourceId), d.version])
    const source = structuredClone(d.source)
    const key = d.sourceId + '/' + d.version
    const range = ranges.get(key)
    if (range) {
      validateLocator(source, range)
      ranges.delete(key)
    }
    if (source.kind === 'text' && source.derivedFrom) {
      // parentVersion is local history. This independent edge may point
      // to an older version of another source. Keep the range in the digest.
      const parent = source.derivedFrom
      link(from, endpoint('source', parent.sourceId, parent.version), 'dependency')
      parent.sourceId = ref('source', parent.sourceId)
    }
    if (source.kind === 'external') {
      external.push({ source: from, needsReview: checks.delete(key) })
    }
    const slots = []
    if (source.kind === 'managed') {
      const bySlot = new Map(d.files.map(slot => [slot.localFileId, slot]))
      if (source.files.length !== d.files.length || bySlot.size !== d.files.length) invalid()
      for (const [i, meta] of source.files.entries()) {
        const slot = bySlot.get(meta.localFileId) ?? invalid()
        bySlot.delete(meta.localFileId)
        meta.localFileId = ref('file', slot.fileId)
        link(from, endpoint('file', slot.fileId), 'attachment', i)
        slots.push([meta.localFileId, slot.state, verified.get(slot.fileId) ?? invalid()])
      }
    } else if (d.files.length) invalid()
    version('source', d.sourceId, head.version, d.version,
      [head.createdAt, writer, d.createdAt, d.parentVersion, d.note, source, slots])
  }
  if (ranges.size) invalid()

  const heads = new Map(input.records.heads.map(h => [h.recordId, h]))
  const definitions = new Map((input.fields ?? []).map(({ snapshot }) => [snapshot.fieldVersionId, snapshot]))
  if (heads.size !== input.records.heads.length) invalid()
  const records = new Map<string, Entity>()
  const recordRef = (id: string) => ref('record', id)
  const pin = (p: SourceRef) => [ref('source', p.sourceId), p.version, p.locator ?? null]
  for (const row of input.records.revisions) {
    const s = row.snapshot
    const head = heads.get(s.recordId) ?? invalid()
    if (head.version === s.version && !same(head, s)) invalid()
    const from = endpoint('record', s.recordId, s.version)
    const revision = endpoint('revision', s.revisionId)
    const rid = ref('revision', s.revisionId)
    link(from, revision, 'revision')
    const writer = author(revision, row.authorId, [rid])
    if (row.restores) link(revision, endpoint('revision', row.restores), 'restore')
    if (row.undoes) link(revision, endpoint('revision', row.undoes), 'undo')
    if (s.runId) link(from, endpoint('run', s.runId), 'execution')
    s.relatedIds.forEach((id, i) => link(from, endpoint('record', id), 'related', i))
    s.mergedIds.forEach((id, i) => link(from, endpoint('record', id), 'merge', i))
    if (s.mergedInto) link(from, endpoint('record', s.mergedInto), 'merge')
    const added = row.action === 'event' ? s.events.at(-1)?.sourceRefs ?? [] : []
    const pins = [...s.sourceRefs, ...row.evidence, ...added]
    pins.forEach((p, i) => link(from, endpoint('source', p.sourceId, p.version), 'evidence', i))
    const events = s.events.map(event => ({
      ...event, id: label(side, 'event', event.id), sourceRefs: event.sourceRefs?.map(pin),
    }))
    version('record', s.recordId, head.version, s.version, {
      ...s, recordId: recordRef(s.recordId), revisionId: rid, runId: s.runId && ref('run', s.runId),
      relatedIds: s.relatedIds.map(recordRef), mergedIds: s.mergedIds.map(recordRef),
      mergedInto: s.mergedInto && recordRef(s.mergedInto), sourceRefs: s.sourceRefs.map(pin), events,
    })
    const group = row.bindings
    const extra: unknown[] = []
    if (group) {
      if (group.template) link(revision, endpoint('template', group.template.templateId, group.template.version), 'member')
      group.fields.forEach((slot, i) => {
        const field = definitions.get(slot.fieldVersionId) ?? invalid()
        link(revision, endpoint('field', field.fieldId, field.version), 'member', i + (group.template ? 1 : 0))
      })
      extra.push(mapBindings(group, (kind, id) => kind === 'fieldVersion'
        ? String(label(side, kind, id)) : ref(kind, id)))
    }
    version('revision', s.revisionId, 1, 1, [writer, label(side, 'operation', row.operationId),
      row.createdAt, row.reason, row.action, row.evidence.map(pin), row.undoes && ref('revision', row.undoes),
      row.restores && ref('revision', row.restores), recordRef(s.recordId), s.version, ...extra])
  }
  // A UUID sort changes after restore. Derive evidence positions from the
  // comparison's stable private event labels instead of either space's keys.
  const byRun = new Map<string, NonNullable<Inventory['runSamples']>>()
  for (const row of input.runSamples ?? []) {
    const id = row.snapshot.run.runId
    const list = byRun.get(id) ?? []
    list.push(row)
    byRun.set(id, list)
  }
  for (const h of heads.values()) {
    records.set(h.recordId, objects.get(recordRef(h.recordId)) ?? invalid())
    if (h.runId) {
      const from = endpoint('run', h.runId)
      const uses = (byRun.get(h.runId) ?? []).toSorted((a, b) =>
        label(side, 'event', a.snapshot.eventId) - label(side, 'event', b.snapshot.eventId))
      const pins = uses.map(({ snapshot: use, authorId, operationId, committedAt }, i) => {
        const { run, sample, role, eventId } = use
        const writer = author(from, authorId, [ref('run', run.runId), i], i)
        link(from, endpoint('sample', sample.sampleId, sample.version), role === 'input' ? 'dependency' : 'member', i)
        link(from, endpoint('revision', run.revisionId), 'revision', i)
        return [role, recordRef(run.recordId), ref('revision', run.revisionId), run.version,
          ref('sample', sample.sampleId), sample.version, label(side, 'event', eventId),
          writer, label(side, 'operation', operationId), committedAt]
      })
      version('run', h.runId, 1, 1, [recordRef(h.recordId), h.execution, ...pins])
      byRun.delete(h.runId)
    }
  }
  for (const f of input.folders) {
    // Folder versions are optimistic locks, not an immutable history.
    const members = f.recordIds.map(id => ({ id, key: recordRef(id) }))
      .sort((a, b) => a.key.localeCompare(b.key))
    version('folder', f.id, 1, 1, [f.kind, f.label, f.removed, f.version, members.map(m => m.key)])
    members.forEach(({ id }, i) => link(endpoint('folder', f.id), endpoint('record', id), 'member', i))
  }

  const workflows = new Map<string, Inventory['workflows']>()
  for (const row of input.workflows) {
    const id = row.snapshot.workflowId
    const group = workflows.get(id) ?? []
    group.push(row)
    workflows.set(id, group)
  }
  for (const [id, group] of workflows) {
    const pins = new Map<string, Entity>()
    const identity = identify('workflow', id)
    for (const row of group) {
      const w = row.snapshot
      author(endpoint('workflow', id, w.version), row.authorId,
        [identity.ref, w.version, row.committedAt, label(side, 'operation', row.operationId)])
      for (const step of w.steps) {
        for (const p of step.recordRefs) pins.set(p.recordId, records.get(p.recordId) ?? invalid())
      }
    }
    const evidence = workflowEvidence({ ...identity, workflowId: id, current: group.length },
      group.map(row => row.snapshot), pins, templateId => ref('template', templateId))
    objects.set(identity.ref, evidence.object)
    for (const item of evidence.links) links.push(item)
  }
  // Human decisions are private provenance. Bind each side to the same
  // versioned refs and opaque event, including a reversal by another actor.
  // Never expose reasons, model inputs or origin identifiers in A13.
  for (const row of input.rejections ?? []) {
    const event = label(side, 'event', row.rejectionId)
    const pins = row.basis.sourceRefs.map(pin => [ref('source', pin.sourceId), pin.version, pin.locator])
    const target = row.basis.targetRef
    const head = target ? [ref('record', target.recordId), target.version] : null
    for (const [index, decision] of [row, row.reversal].entries()) {
      if (!decision) continue
      const entries = authors.get(decision.authorId) ?? []
      entries.push(hash(['rejection', event, index, pins, head, label(side, 'operation', decision.operationId),
        decision.committedAt, decision.reason]))
      authors.set(decision.authorId, entries)
    }
  }
  for (const [id, entries] of authors) version('actor', id, 1, 1, entries.sort())

  if (checks.size || trash.size || byRun.size || batches.size) invalid()
  let versions = 0
  for (const entity of objects.values()) {
    entity.versions.sort((a, b) => a.version - b.version)
    versions += entity.versions.length
  }
  return {
    counts: { objects: objects.size, versions, links: links.length, files: files.length, external: external.length },
    objects: [...objects.values()], files, links, external,
  }
}

// Supply independent reads, including byte verification. The mapped plan
// alone cannot prove the target was written. A13 decides reconciliation.
export function buildRestoreEvidence(plan: Plan, before: Inventory, after: Inventory,
  pendingAfter: Pending, pendingBefore: Pending = []): RestoreEvidence {
  try {
    const label = privateLabels(plan, before)
    const result: RestoreEvidence = {
      format: 'restore-evidence/1', mapping: plan.mapping(),
      before: project(plan, 'before', before, label, pendingBefore),
      after: project(plan, 'after', after, label, pendingAfter),
    }
    if (!isRestoreEvidence(result)) invalid()
    return result
  } catch { invalid() }
}
