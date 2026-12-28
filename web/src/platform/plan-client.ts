import { Check, Equal } from '@sinclair/typebox/value'
import { bindingDetail, createWithBindings, type BindingDetail, type CreateWithBindings,
  type RecordBindings } from '../../../contracts/record-bindings.ts'
import { recordReceipt, undo, type Undo, type RecordDetail, type RecordReceipt } from '../../../contracts/records.ts'
import { id } from '../../../contracts/identity.ts'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import { isExecutePlansRequest, isExecutePlansReceipt, type ExecutePlansRequest, type ExecutePlansReceipt } from '../../../contracts/execute-plans.ts'
import { recordFieldClient, type FieldWrite } from './record-field-client.ts'
import { catalogWrites } from './catalog-requests.ts'
import { catalogReads } from './catalog-reads.ts'
import { aligned, copySelection, draftBindings, templateRows, type Answers, type Selection } from './plan-fields.ts'

type Write = FieldWrite | { method: 'POST', body: CreateWithBindings | ExecutePlansRequest | Undo, operationId: string }
type Transport = (path: string, request: { signal: AbortSignal } & ({ method: 'GET' } | Write),
  status: 200 | 201) => Promise<unknown>
export type PlanView = { record: RecordDetail, detail: BindingDetail, template?: TemplateVersion }

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

export function planClient(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
) {
  // Only this session's validated, immutable previews can authorize a write.
  const records = new WeakSet<RecordDetail>()
  const templates = new WeakSet<TemplateVersion>()
  const previews = new WeakSet<PlanView>()
  function remember<T extends object>(issued: WeakSet<T>, value: T): T {
    const copy = freeze(structuredClone(value))
    issued.add(copy)
    return copy
  }
  function active(signal?: AbortSignal) {
    guard()
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
  }
  async function request(path: string, signal?: AbortSignal, write?: Write) {
    active(signal)
    const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    try {
      return await transport(path, write ? { ...write, signal: combined } : { method: 'GET', signal: combined },
        write?.method === 'POST' && !path.endsWith('/undo') && path !== '/review/uphold' && path !== '/review/dispute'
          ? 201 : 200)
    } finally { active(signal) }
  }
  const catalog = catalogReads((path, options) => request(path, options.signal), active)

  const writes = catalogWrites(async (path, { signal, operationId, method, body }, status) => {
    if (method !== 'POST' || status !== 200 || !path.endsWith('/undo') || !Check(undo, body)) {
      throw error('INVALID_INPUT')
    }
    return request(path, signal, { method, operationId, body })
  }, active)

  async function template(templateId: string, version: number, signal?: AbortSignal) {
    active(signal)
    if (!Check(id, templateId) || !Number.isInteger(version) || version < 1 || version > 2147483647) {
      throw error('INVALID_INPUT')
    }
    const value = await request('/record-templates/' + templateId + '?version=' + version, signal)
    active(signal)
    if (!isTemplateVersion(value) || value.removed || value.templateId !== templateId || value.version !== version) {
      throw error('INVALID_RESPONSE')
    }
    return remember(templates, value)
  }

  async function revisions(recordId: string, signal?: AbortSignal) {
    const rows = await catalog.listRecordRevisions(recordId, signal)
    active(signal)
    return rows.map(row => {
      if (!row.snapshot) throw error('INVALID_RESPONSE')
      return remember(records, row.snapshot)
    })
  }

  async function view(record: RecordDetail, signal?: AbortSignal): Promise<PlanView> {
    active(signal)
    if (!records.has(record)) throw error('INVALID_INPUT')
    const data = await request('/records/' + record.recordId + '/fields?version=' + record.version, signal)
    active(signal)
    if (!Check(bindingDetail, data) || data.recordId !== record.recordId || data.version !== record.version ||
        data.revisionId !== record.revisionId) throw error('INVALID_RESPONSE')
    const pin = data.bindings?.template
    const original = pin && await template(pin.templateId, pin.version, signal)
    active(signal)
    if (!aligned(data, original)) throw error('INVALID_RESPONSE')
    return remember(previews, { record, detail: data, ...(original && { template: original }) })
  }

  function prepare(body: CreateWithBindings, expected: RecordBindings, definitions: BindingDetail['definitions']) {
    if (!Check(createWithBindings, body)) throw error('INVALID_INPUT')
    const operationId = crypto.randomUUID()
    const write: Write = freeze({ method: 'POST' as const, operationId, body })
    const source = 'copyPlan' in body ? body.copyPlan : undefined
    const title = 'record' in body ? body.record.body : ''
    const experiment = 'record' in body && body.record.kind === 'experiment'
    let receipt: RecordReceipt | undefined
    let inFlight = false

    // After a valid receipt even a failed read can retry only GETs. A lost
    // receipt retains the same UUID and exact immutable command.
    return {
      experiment,
      get confirmed() { return !!receipt },
      async save(signal?: AbortSignal) {
        active(signal)
        if (inFlight) throw error('BUSY')
        inFlight = true
        try {
          if (!receipt) {
            const result = await request('/records', signal, write)
            active(signal)
            if (!Check(recordReceipt, result) || !!result.runId !== experiment || result.version !== 1 ||
                result.recordId === source?.recordId || result.revisionId === source?.revisionId) {
              throw error('INVALID_RESPONSE')
            }
            receipt = { ...result }
          }
          const history = await revisions(receipt.recordId, signal)
          active(signal)
          const first = history[0]
          if (!first || first.revisionId !== receipt.revisionId || first.runId !== receipt.runId ||
              first.kind !== (experiment ? 'experiment' : 'plan') ||
              first.execution !== (experiment ? 'ended' : 'planned') || first.body !== title ||
              first.events.length || first.sourceRefs.length || Object.keys(first.sections).length ||
              first.mergedInto || first.mergedIds.length || first.filing !== 'unfiled' ||
              !Equal(first.occurred, { precision: 'unknown', localDate: null }) ||
              !Equal(first.relatedIds, source ? [source.recordId] : [])) throw error('INVALID_RESPONSE')
          const saved = await view(first, signal)
          active(signal)
          if (!Equal(saved.detail.bindings, expected) || !Equal(saved.detail.definitions, definitions)) {
            throw error('INVALID_RESPONSE')
          }
          return { history, saved }
        } finally { inFlight = false }
      },
    }
  }

  return {
    lifetime, template, view,
    fields: recordFieldClient({
      active, error, history: revisions, view, issued: value => previews.has(value),
      impact: catalog.getUndoImpact, undo: writes.undoRevision!,
      request: (path, signal, write) => request(path, signal, write),
    }),
    prepareExecution(selection: readonly RecordDetail[], state: ExecutePlansRequest['state'], confirmed: true) {
      active()
      if (confirmed !== true || !Array.isArray(selection) || !selection.length || selection.length > 20) {
        throw error('INVALID_INPUT')
      }
      const plans = selection.map(record => {
        if (!records.has(record) || record.kind !== 'plan' || record.execution !== 'planned' ||
            record.mergedInto || record.mergedIds.length || record.runId) throw error('INVALID_INPUT')
        const { recordId, revisionId, version } = record
        return { recordId, revisionId, version }
      })
      const body = freeze({ plans, confirmedRecordIds: plans.map(plan => plan.recordId), state })
      if (!isExecutePlansRequest(body)) throw error('INVALID_INPUT')
      const operationId = crypto.randomUUID()
      let sending = false
      let receipt: ExecutePlansReceipt | undefined
      return {
        async send(signal?: AbortSignal) {
          active(signal)
          if (receipt) return receipt
          if (sending) throw error('BUSY')
          sending = true
          try {
            const result = await request('/batches/execute-plans', signal,
              { method: 'POST', body: structuredClone(body), operationId })
            active(signal)
            if (!isExecutePlansReceipt(result, body)) throw error('INVALID_RESPONSE')
            receipt = freeze(structuredClone(result))
            return receipt
          } finally { sending = false }
        },
      }
    },
    async list(cursor?: string, signal?: AbortSignal) {
      const page = await catalog.listRecords({ cursor, limit: 20 }, signal)
      active(signal)
      return { ...page, items: page.items.map(record => remember(records, record)) }
    },
    async history(record: RecordDetail, signal?: AbortSignal) {
      active(signal)
      if (!records.has(record)) throw error('INVALID_INPUT')
      const rows = await revisions(record.recordId, signal)
      active(signal)
      if (!Equal(rows[record.version - 1], record)) throw error('INVALID_RESPONSE')
      return rows
    },
    create(original: TemplateVersion, title: string, answers: Answers) {
      active()
      if (!templates.has(original) || typeof title !== 'string' ||
          title.length > 256 || /[\p{Cc}\p{Cs}]/u.test(title)) throw error('INVALID_INPUT')
      const bindings = draftBindings(original, answers)
      if (!bindings) throw error('INVALID_INPUT')
      const record = { kind: 'plan' as const, execution: 'planned' as const, body: title.trim() }
      return prepare({ record, bindings }, bindings, templateRows(original).map(row => row.field))
    },
    registerExperiment(original: TemplateVersion, body: string, answers: Answers, confirmExecution: true) {
      active()
      if (confirmExecution !== true || !templates.has(original) || typeof body !== 'string' ||
          body.length > 256 || /[\p{Cc}\p{Cs}]/u.test(body) || (!body.trim() && !answers.size)) {
        throw error('INVALID_INPUT')
      }
      const bindings = draftBindings(original, answers, true)
      if (!bindings) throw error('INVALID_INPUT')
      const record = { kind: 'experiment' as const, execution: 'ended' as const, confirmExecution, body: body.trim() }
      return prepare({ record, bindings }, bindings, templateRows(original).map(row => row.field))
    },
    copy(original: PlanView, selection: Selection) {
      active()
      if (!previews.has(original)) throw error('INVALID_INPUT')
      const selected = copySelection(original.detail, selection)
      if (!selected) throw error('INVALID_INPUT')
      const ids = new Set(selected.copyPlan.fields.map(f => f.fieldVersionId))
      return prepare({ copyPlan: selected.copyPlan }, selected.expected,
        original.detail.definitions.filter(f => ids.has(f.fieldVersionId)))
    },
  }
}

export type PlanClient = ReturnType<typeof planClient>
export type PlanAttempt = ReturnType<PlanClient['create']>
