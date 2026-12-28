import { Check, Equal } from '@sinclair/typebox/value'
import { isFieldPage, type FieldPage } from '../../../contracts/field-catalog.ts'
import { isFieldDefinition, isFieldVersion, type FieldDefinition, type FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity, matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { id } from '../../../contracts/identity.ts'
import { isRecordBindings, patchWithBindings, type RecordBindings } from '../../../contracts/record-bindings.ts'
import { recordReceipt, sourceRef, type RecordDetail, type RecordReceipt, type SourceRef } from '../../../contracts/records.ts'
import { upholdInput, type UpholdRequest } from '../../../contracts/review-uphold.ts'
import { isPinnedSource } from '../../../contracts/source-catalog.ts'
import { versionQuery } from '../../../contracts/sources.ts'
import type { CatalogWorkspacePort } from '../features/catalog/types.ts'
import type { PlanView } from './plan-client.ts'

export type FieldWrite =
  | { method: 'POST', body: { definition: FieldDefinition }, operationId: string }
  | { method: 'POST', body: UpholdRequest, operationId: string }
  | { method: 'PATCH', body: { baseVersion: number, reason: string, bindings: RecordBindings }, operationId: string }

export type EditableSlot = { field: FieldVersion, entry?: FieldValue }
type Read = (path: string, signal: AbortSignal, write?: FieldWrite) => Promise<unknown>
type Hooks = {
  request: Read, active: (signal?: AbortSignal) => void, error: (code: string) => Error,
  history: (recordId: string, signal?: AbortSignal) => Promise<RecordDetail[]>,
  view: (record: RecordDetail, signal?: AbortSignal) => Promise<PlanView>,
  issued: (view: PlanView) => boolean,
  impact: NonNullable<CatalogWorkspacePort['getUndoImpact']>,
  undo: NonNullable<CatalogWorkspacePort['undoRevision']>,
}

export function canEditValue(record: RecordDetail, field: FieldVersion, entry?: FieldValue) {
  if (record.mergedInto || (record.kind === 'plan' && !record.runId && field.definition.role !== 'planned')) return false
  return !entry || (entry.status === 'confirmed' && !entry.disputed &&
    (!entry.detection || entry.detection === 'quantified') && !entry.subjectRef && !entry.measurementId)
}

export function recordFieldClient({ request, active, error, history, view, issued, impact, undo }: Hooks) {
  const issuedFields = new WeakSet<FieldVersion>()
  const issuedSummaries = new WeakSet<FieldPage['items'][number]>()
  function issue(field: FieldVersion) {
    const copy = structuredClone(field)
    function lock(value: object) {
      for (const child of Object.values(value)) if (child && typeof child === 'object') lock(child)
      Object.freeze(value)
    }
    lock(copy)
    issuedFields.add(copy)
    return copy
  }

  function validateSlots(original: PlanView, slots: readonly EditableSlot[]) {
    const { record, detail } = original
    const previous = detail.bindings?.fields ?? []
    if (!issued(original) || record.mergedInto || slots.length < previous.length || slots.length > 256 ||
        new Set(slots.map(s => s.field.fieldId)).size !== slots.length) throw error('INVALID_INPUT')
    const fields = slots.map(({ field, entry }, index) => {
      const old = previous[index]
      if (old ? field !== detail.definitions[index] : !issuedFields.has(field) || !canEditValue(record, field)) {
        throw error('INVALID_INPUT')
      }
      const fieldVersionId = field.fieldVersionId
      if (entry && !matchesFieldValue(field, entry)) throw error('INVALID_INPUT')
      if (!Equal(entry, old?.entry)) {
        if (!canEditValue(record, field, old?.entry)) throw error('INVALID_INPUT')
        if (entry) {
          const { role, timepoint, reference } = field.definition
          const expected = old?.entry ?? { fieldVersionId, role, status: 'confirmed', disputed: false, evidence: [],
            ...(timepoint && { timepoint }), ...(reference && { reference }) }
          if (!Equal(entry, { ...expected, value: entry.value })) throw error('INVALID_INPUT')
        }
      }
      return entry ? { fieldVersionId, entry } : { fieldVersionId }
    })
    const bindings = { ...detail.bindings, fields }
    if (!isRecordBindings(bindings) || Equal(bindings, detail.bindings)) throw error('INVALID_INPUT')
    return bindings
  }

  async function readBack(record: RecordDetail, receipt: RecordReceipt, bindings: RecordBindings | null,
    definitions: FieldVersion[], signal: AbortSignal) {
    const revisions = await history(record.recordId, signal)
    active(signal)
    const next = revisions[receipt.version - 1]
    if (!next || !Equal(next, { ...record, ...receipt, modifiedAt: next.modifiedAt })) throw error('INVALID_RESPONSE')
    const saved = await view(next, signal)
    active(signal)
    if (!Equal(saved.detail.bindings, bindings) || !Equal(saved.detail.definitions, definitions)) {
      throw error('INVALID_RESPONSE')
    }
    return { history: revisions, saved }
  }

  // Fix the operation key and the expected revision at confirmation time.
  // After a receipt, a retry may only re-read that exact revision.
  function prepareRevision(record: RecordDetail, path: string, write: FieldWrite,
    expected: RecordBindings, definitions: FieldVersion[]) {
    let receipt: RecordReceipt | undefined
    let sending: AbortSignal | undefined
    return {
      get confirmed() { return !!receipt },
      async save(signal: AbortSignal) {
        active(signal)
        if (sending && !sending.aborted) throw error('BUSY')
        sending = signal
        try {
          if (!receipt) {
            const data = await request(path, signal, structuredClone(write))
            active(signal)
            if (!Check(recordReceipt, data) || data.recordId !== record.recordId || data.version !== record.version + 1 ||
                data.revisionId === record.revisionId || data.runId !== record.runId) throw error('INVALID_RESPONSE')
            receipt = { ...data }
          }
          return await readBack(record, receipt, expected, definitions, signal)
        } finally { if (sending === signal) sending = undefined }
      },
    }
  }

  function prepareDecision(action: 'dispute' | 'uphold') {
    return (original: PlanView, fieldVersionId: string, evidence: readonly SourceRef[], reason: string) => {
      active()
      if (!issued(original) || original.record.mergedInto) throw error('INVALID_INPUT')
      const { record, detail } = original
      const { recordId, revisionId, version, runId } = record
      const body = structuredClone({ target: { recordId, revisionId, version, ...(runId && { runId }) },
        fieldVersionId, evidence: [...evidence], reason })
      const expected = structuredClone(detail.bindings)
      const entry = expected?.fields.find(f => f.fieldVersionId === fieldVersionId)?.entry
      const mark = action === 'dispute'
      if (!expected || !entry || entry.disputed === mark || entry.status !== 'confirmed' || !entry.value ||
          !Check(upholdInput, body) || !reason.trim() || reason.length > 4096 || /[\u0000\p{Cs}]/u.test(reason) ||
          body.evidence.some(ref => !record.sourceRefs.some(pin => Equal(pin, ref))) ||
          !body.evidence.some(ref => !entry.evidence.some(pin => pin.sourceId === ref.sourceId))) {
        throw error('INVALID_INPUT')
      }
      const added = body.evidence.filter(ref => !entry.evidence.some(old => Equal(old, ref)))
      if (mark) {
        const field = detail.definitions.find(f => f.fieldVersionId === fieldVersionId)
        const precise = [...entry.evidence, ...added].filter(ref => ref.locator && ref.locator.kind !== 'cell')
        if (!field || !confirmedQuantity(field, entry) || new Set(precise.map(p => p.sourceId)).size < 2) {
          throw error('INVALID_INPUT')
        }
      }
      entry.disputed = mark
      entry.evidence.push(...added)
      if (!isRecordBindings(expected)) throw error('INVALID_INPUT')
      return prepareRevision(record, '/review/' + action, { method: 'POST', operationId: crypto.randomUUID(), body },
        expected, detail.definitions)
    }
  }

  return {
    prepareDispute: prepareDecision('dispute'),
    prepareUphold: prepareDecision('uphold'),
    async readQuote(original: PlanView, pin: SourceRef, signal: AbortSignal): Promise<string> {
      active(signal)
      if (!issued(original) || !Check(sourceRef, pin)) throw error('INVALID_INPUT')
      // Use the immutable record pin for both the GET and the slice. A whole
      // source link does not authorize a range supplied by the caller.
      const linked = original.record.sourceRefs.find(ref => Equal(ref, pin))
      if (linked?.locator?.kind !== 'text' || !Check(versionQuery, { version: String(linked.version) })) {
        throw error('INVALID_INPUT')
      }
      const { sourceId, version, locator: { start, end } } = linked
      if (!Number.isSafeInteger(start) || start < 0 || start >= end) throw error('INVALID_INPUT')
      const row = await request('/sources/' + sourceId + '?version=' + version, signal)
      active(signal)
      if (!isPinnedSource(row, { sourceId, version }) || row.source.kind !== 'text') throw error('INVALID_RESPONSE')

      // Count code points on the raw revision, without normalizing CRLF or
      // materializing the entire source as an array. Never follow derivedFrom.
      const { text } = row.source
      let index = 0, offset = 0, from = 0
      for (const point of text) {
        if (index === start) from = offset
        offset += point.length
        if (++index === end) {
          const quote = text.slice(from, offset)
          if (!quote.trim() || /[\u0000\p{Cs}]/u.test(quote)) break
          return quote
        }
      }
      throw error('INVALID_RESPONSE')
    },
    async latest(original: PlanView, signal: AbortSignal) {
      active(signal)
      if (!issued(original)) throw error('INVALID_INPUT')
      const { record } = original
      const rows = await history(record.recordId, signal)
      active(signal)
      if (rows.length <= record.version || !Equal(rows[record.version - 1], record)) throw error('INVALID_RESPONSE')
      const saved = await view(rows.at(-1)!, signal)
      active(signal)
      return { history: rows, saved }
    },
    async reviewUndo(merged: PlanView, prior: PlanView, signal: AbortSignal) {
      active(signal)
      const { recordId, revisionId, version: selected } = merged.record
      if (!issued(merged) || !issued(prior) || prior.record.version + 1 !== selected ||
          !Equal(merged.record, { ...prior.record, revisionId, version: selected, modifiedAt: merged.record.modifiedAt }) ||
          Equal(prior.detail.bindings, merged.detail.bindings)) throw error('INVALID_INPUT')
      // A later body-only edit may be preserved by a compensation. Pin the head
      // separately and never predict a rollback across changed field bindings.
      const rows = await history(recordId, signal)
      active(signal)
      if (!Equal(rows[selected - 1], merged.record) || !Equal(rows[selected - 2], prior.record)) throw error('INVALID_RESPONSE')
      const record = rows.at(-1)!
      const { version } = record
      const head = version === selected ? merged : await view(record, signal)
      active(signal)
      if (record.mergedInto || !Equal(head.detail.bindings, merged.detail.bindings) ||
          !Equal(head.detail.definitions, merged.detail.definitions)) throw error('STALE_PREVIEW')
      const check = await impact(revisionId, signal)
      active(signal)
      if (check.blocked.length || check.revisionId !== revisionId ||
          !Equal(check.later, version === selected ? [] : [recordId]) || (version > selected && !check.compensationRequired) ||
          check.baseVersion !== version || !Equal(check.targets, [{ id: recordId, baseVersion: version }])) {
        throw error('STALE_PREVIEW')
      }
      return {
        version, compensation: check.compensationRequired, references: check.references.length,
        prepare(reason: string, confirm: boolean) {
          active()
          if (!reason.trim() || reason.length > 4096 || /[\u0000\ud800-\udfff]/u.test(reason) ||
              (check.compensationRequired && !confirm)) throw error('INVALID_INPUT')
          const body = { baseVersion: version, preview: check.preview, reason,
            ...(check.compensationRequired && { confirmCompensation: true }) }
          let receipt: RecordReceipt | undefined
          return {
            get confirmed() { return !!receipt },
            async save(signal: AbortSignal) {
              active(signal)
              if (!receipt) {
                const { items } = await undo(revisionId, body, signal)
                active(signal)
                const item = items[0]
                if (items.length !== 1 || !item || item.recordId !== recordId || item.version !== version + 1 ||
                    item.runId !== record.runId || item.revisionId === prior.record.revisionId) throw error('INVALID_RESPONSE')
                receipt = { ...item }
              }
              return readBack(record, receipt, prior.detail.bindings, prior.detail.definitions, signal)
            },
          }
        },
      }
    },
    async list(after: string | undefined, signal: AbortSignal) {
      if (after !== undefined && !Check(id, after)) throw error('INVALID_INPUT')
      const page = await request('/field-definitions?limit=30' + (after ? '&after=' + after : ''), signal)
      active(signal)
      if (!isFieldPage(page) || page.items.length > 30 || (page.next && page.items.length !== 30) ||
          page.items.some(row => after && row.fieldId <= after)) throw error('INVALID_RESPONSE')
      const copy = structuredClone(page)
      for (const row of copy.items) issuedSummaries.add(Object.freeze(row))
      return copy
    },
    async read(summary: FieldPage['items'][number], signal: AbortSignal) {
      if (!issuedSummaries.has(summary)) throw error('INVALID_INPUT')
      const { fieldId, version, fieldVersionId, ...info } = summary
      const row = await request('/field-definitions/' + fieldId + '?version=' + version, signal)
      active(signal)
      if (!isFieldVersion(row) || row.fieldId !== fieldId || row.fieldVersionId !== fieldVersionId ||
          row.version !== version || !Equal(row.definition, { ...row.definition, ...info })) throw error('INVALID_RESPONSE')
      return issue(row)
    },
    define(input: FieldDefinition) {
      active()
      if (!isFieldDefinition(input)) throw error('INVALID_INPUT')
      const definition = structuredClone(input)
      const operationId = crypto.randomUUID()
      let saved: FieldVersion | undefined
      let sending: AbortSignal | undefined
      return async (signal: AbortSignal) => {
        active(signal)
        if (saved) return saved
        if (sending && !sending.aborted) throw error('BUSY')
        sending = signal
        try {
          const result = await request('/field-definitions', signal, {
            method: 'POST', operationId, body: { definition: structuredClone(definition) },
          })
          active(signal)
          if (!isFieldVersion(result) || result.version !== 1 || !Equal(result.definition, definition)) {
            throw error('INVALID_RESPONSE')
          }
          saved = issue(result)
          return saved
        } finally { if (sending === signal) sending = undefined }
      }
    },
    prepare(original: PlanView, slots: readonly EditableSlot[], reason: string) {
      active()
      const { record } = original
      const body = structuredClone({ baseVersion: record.version, bindings: validateSlots(original, slots), reason })
      if (!Check(patchWithBindings, body) || !reason.trim() || /[\u0000\ud800-\udfff]/u.test(reason)) {
        throw error('INVALID_INPUT')
      }
      return prepareRevision(record, '/records/' + record.recordId, { method: 'PATCH', operationId: crypto.randomUUID(), body },
        body.bindings, slots.map(s => s.field))
    },
  }
}

export type RecordFieldClient = ReturnType<typeof recordFieldClient>
