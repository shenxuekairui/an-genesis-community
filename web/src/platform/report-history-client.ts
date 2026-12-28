import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { isReportSnapshot, type ReportSnapshot, type ReportSourceKind } from '../../../contracts/report.ts'
import {
  isSavedReport, reportCitation, reportEdit, reportPage, reportReceipt, reportRestore, reportSelection, savedReport,
  type ReportCitation, type ReportEdit, type ReportPage, type ReportReceipt, type ReportRestore, type ReportSelection,
  type SavedReport,
} from '../../../contracts/report-history.ts'
import { SessionRequestError } from './request-error.ts'
import { reportProseClient } from './report-prose-client.ts'

type Transport = (path: string, options: {
  signal: AbortSignal, method: 'GET' | 'POST', body?: object, operationId?: string,
}, transfer: { status: 200 | 201 | 202, reportOperation?: (value: string | null) => void, pdf?: ReportReceipt }) => Promise<unknown>

export type ReportAttempt = { readonly confirmed: boolean, save(signal: AbortSignal): Promise<SavedReport> }
type Preview = { selection: ReportSelection, operationId: string, attempt?: ReportAttempt }
type Intent =
  | { kind: 'create', snapshot: ReportSnapshot, body: ReportSelection }
  | { kind: 'edit', reportId: string, body: ReportEdit }
  | { kind: 'restore', reportId: string, body: ReportRestore }
type Expected = Pick<SavedReport, 'body' | 'restores' | 'snapshot'>

function invalid(): never { throw new SessionRequestError('INVALID_INPUT', 0, false, undefined, 0, false) }
function unexpected(): never { throw new SessionRequestError('INVALID_RESPONSE') }
const versionOf = (value: number) => Number.isInteger(value) && value > 0 && value <= 2147483647
function validCutoff(asOf: string) {
  const time = new Date(asOf)
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 19) === asOf.slice(0, 19)
}
const validText = (body: string) => !/[\0\p{Cs}]/u.test(body)

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

// The public snapshot must retain the baseline's ordered local citation codes.
function validSnapshot(data: unknown, version: number, count?: number): data is ReportSnapshot {
  if (!isReportSnapshot(data) || data.version !== version || data.citations.length > 4096) return false
  let records = 0, measurements = 0, analyses = 0
  for (const pin of data.citations) {
    if (pin.code.startsWith('R-')) {
      if (measurements || analyses || pin.code !== 'R-' + ++records || pin.analysisVersion !== undefined) return false
    } else if (pin.code.startsWith('M-')) {
      if (analyses || pin.code !== 'M-' + ++measurements || pin.version !== 1 || pin.analysisVersion !== undefined) return false
    } else if (pin.code !== 'A-' + ++analyses ||
        (pin.analysisVersion !== undefined && pin.analysisVersion >= pin.version)) return false
  }
  return records > 0 && records <= 100 && (count === undefined || count === records)
}

export function matchesReportCitation(data: unknown, code: string,
  pin?: ReportSnapshot['citations'][number]): data is ReportCitation {
  if (!Check(reportCitation, data) || data.code !== code ||
      (pin && (pin.code !== code || pin.version !== data.version))) return false
  return data.kind !== 'analysis' || ((data.selectedVersion === null || data.selectedVersion < data.version) &&
    (!pin || (pin.analysisVersion ?? null) === data.selectedVersion))
}

export function reportHistoryClient(send: Transport, guard: () => void) {
  // Each preview keeps its operation and ordered record IDs private to this
  // binding. Only the broad source kind can appear on the public snapshot.
  const previews = new WeakMap<ReportSnapshot, Preview>()
  // Keep only the currently inspected versions. A miss requires a fixed read
  // before the first edit/restore, never reconstruction from view text.
  const recent = new Map<string, SavedReport>()
  function active(signal?: AbortSignal) {
    guard()
    signal?.throwIfAborted()
  }

  async function preview(input: readonly string[], signal: AbortSignal, sourceKind?: ReportSourceKind): Promise<ReportSnapshot> {
    active(signal)
    if (!Array.isArray(input) || input.length > 100) invalid()
    const recordIds = [...new Set(input)]
    const selection: ReportSelection = sourceKind === undefined ? { recordIds } : { recordIds, sourceKind }
    if (!Check(reportSelection, selection)) invalid()
    const header: { operationId: string | null } = { operationId: null }
    const data = await send('/reports/preview', { method: 'POST', signal, body: freeze(selection) },
      { status: 200, reportOperation: value => { header.operationId = value } })
    active(signal)
    const { operationId } = header
    if (!Check(id, operationId) || !validSnapshot(data, 1, recordIds.length) || data.sourceKind !== sourceKind) unexpected()
    previews.set(data, { selection, operationId })
    return freeze(data)
  }

  async function readVersion(reportId: string, version: number | undefined, signal: AbortSignal,
    expected?: Expected): Promise<SavedReport> {
    active(signal)
    if (!Check(id, reportId) || (version !== undefined && !versionOf(version))) invalid()
    const path = '/reports/' + reportId + (version === undefined ? '' : '?version=' + version)
    const data = await send(path, { method: 'GET', signal }, { status: 200 })
    active(signal)
    if (!Check(savedReport, data) || data.reportId !== reportId || (version !== undefined && version !== data.version) ||
        !validSnapshot(data.snapshot, data.version) || !validText(data.body) || (data.version === 1 && data.body !== '') ||
        (data.restores !== null && data.restores >= data.version - 1)) unexpected()
    if (expected && (data.body !== expected.body || data.restores !== expected.restores ||
        !Equal(data.snapshot, { ...expected.snapshot, version: data.version }))) unexpected()
    for (const known of recent.values()) {
      if (known.reportId !== reportId) continue
      if (!Equal(data.snapshot, { ...known.snapshot, version: data.version }) ||
          (known.version === data.version && (known.body !== data.body || known.restores !== data.restores)) ||
          (known.version === data.restores && known.body !== data.body) ||
          (known.restores === data.version && known.body !== data.body)) unexpected()
    }
    recent.set(reportId + '/' + data.version, freeze(data))
    if (recent.size > 2) recent.delete(recent.keys().next().value!)
    return data
  }

  function attempt(intent: Intent, operationId: string): ReportAttempt {
    const path = intent.kind === 'create' ? '/reports' : '/reports/' + intent.reportId + '/' + intent.kind
    const version = intent.kind === 'create' ? 1 : intent.body.baseVersion + 1
    let receipt: ReportReceipt | undefined
    let sending: AbortSignal | undefined
    let expected: Expected | undefined
    return {
      get confirmed() { return !!receipt },
      async save(signal) {
        active(signal)
        if (sending && !sending.aborted) throw new SessionRequestError('BUSY')
        sending = signal
        try {
          if (!expected) {
            if (intent.kind === 'create') {
              expected = { snapshot: intent.snapshot, body: '', restores: null }
            } else {
              const { reportId, body: { baseVersion } } = intent
              const base = recent.get(reportId + '/' + baseVersion) ?? await readVersion(reportId, baseVersion, signal)
              active(signal)
              if (intent.kind === 'edit') {
                expected = { snapshot: base.snapshot, body: intent.body.body, restores: null }
              } else {
                const { fromVersion } = intent.body
                const prior = recent.get(reportId + '/' + fromVersion) ?? await readVersion(reportId, fromVersion, signal)
                active(signal)
                if (!Equal(prior.snapshot, { ...base.snapshot, version: fromVersion })) unexpected()
                expected = { snapshot: base.snapshot, body: prior.body, restores: fromVersion }
              }
            }
          }
          if (!receipt) {
            const data = await send(path, { method: 'POST', operationId, body: structuredClone(intent.body), signal },
              { status: 201 })
            active(signal)
            if (!Check(reportReceipt, data) || data.version !== version ||
                (intent.kind !== 'create' && data.reportId !== intent.reportId)) unexpected()
            receipt = { ...data }
          }
          // The receipt fixes the only revision allowed on all subsequent tries.
          const saved = await readVersion(receipt.reportId, receipt.version, signal, expected)
          active(signal)
          return saved
        } finally { if (sending === signal) sending = undefined }
      },
    }
  }

  return {
    prose: reportProseClient(send, guard),
    preview,
    async previewCitation(snapshot: ReportSnapshot, code: string, signal: AbortSignal): Promise<ReportCitation> {
      active(signal)
      const issued = previews.get(snapshot)
      if (!issued) invalid()
      const pin = snapshot.citations.find(item => item.code === code)
      if (!pin) invalid()
      // The server-issued number identifies the preview. It is never sent
      // as a write key or redeemed for a saved report by this read.
      const body = { ...issued.selection, operationId: issued.operationId }
      const data = await send('/reports/preview/citations/' + code, { method: 'POST', signal, body }, { status: 200 })
      active(signal)
      if (!matchesReportCitation(data, code, pin)) unexpected()
      return data
    },
    async downloadPdf(report: SavedReport, signal: AbortSignal): Promise<Blob> {
      active(signal)
      if (!isSavedReport(report)) invalid()
      const { reportId, version } = report
      const known = recent.get(reportId + '/' + version)
      if (known && !Equal(known, report)) invalid()
      const data = await send('/reports/' + reportId + '/versions/' + version + '/pdf',
        { method: 'GET', signal }, { status: 200, pdf: { reportId, version } })
      active(signal)
      if (!(data instanceof Blob) || data.type !== 'application/pdf' || !data.size) unexpected()
      return data
    },
    read: (reportId: string, version: number | undefined, signal: AbortSignal) => readVersion(reportId, version, signal),
    prepareCreate(snapshot: ReportSnapshot) {
      active()
      const issued = previews.get(snapshot)
      if (!issued) invalid()
      return issued.attempt ??= attempt({ kind: 'create', snapshot, body: issued.selection }, issued.operationId)
    },
    prepareEdit(reportId: string, input: ReportEdit) {
      active()
      if (!Check(id, reportId) || !Check(reportEdit, input) || !validText(input.body) ||
          !versionOf(input.baseVersion + 1)) invalid()
      return attempt({ kind: 'edit', reportId, body: structuredClone(input) }, crypto.randomUUID())
    },
    prepareRestore(reportId: string, input: ReportRestore) {
      active()
      if (!Check(id, reportId) || !Check(reportRestore, input) || !versionOf(input.baseVersion + 1) ||
          input.fromVersion >= input.baseVersion) invalid()
      return attempt({ kind: 'restore', reportId, body: structuredClone(input) }, crypto.randomUUID())
    },
    async list(after: string | null, signal: AbortSignal): Promise<ReportPage> {
      active(signal)
      if (after !== null && !Check(id, after)) invalid()
      const data = await send('/reports' + (after === null ? '' : '?after=' + after),
        { method: 'GET', signal }, { status: 200 })
      active(signal)
      if (!Check(reportPage, data) ||
          new Set(data.items.map(row => row.reportId)).size !== data.items.length ||
          data.items.some(row => row.reportId === after || !validCutoff(row.asOf)) ||
          (data.next !== null && data.items.at(-1)?.reportId !== data.next)) unexpected()
      return data
    },
    async citation(reportId: string, version: number, code: string, signal: AbortSignal): Promise<ReportCitation> {
      active(signal)
      if (!Check(id, reportId) || !versionOf(version) || typeof code !== 'string' || !/^[RMA]-[1-9][0-9]{0,3}$/.test(code)) {
        invalid()
      }
      // Citation pins belong to the frozen baseline shared by all versions.
      const known = [...recent.values()].find(row => row.reportId === reportId)
      const pin = known?.snapshot.citations.find(item => item.code === code)
      if (known && !pin) invalid()
      const data = await send('/reports/' + reportId + '/versions/' + version + '/citations/' + code,
        { method: 'GET', signal }, { status: 200 })
      active(signal)
      if (!matchesReportCitation(data, code, pin)) unexpected()
      return data
    },
  }
}

type Client = ReturnType<typeof reportHistoryClient>
type Optional = 'downloadPdf' | 'prose'
export type ReportHistoryClient = Omit<Client, Optional> & Partial<Pick<Client, Optional>>
