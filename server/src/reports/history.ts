import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { reportEdit, reportRestore, type ReportEdit, type ReportRestore, type ReportReceipt } from '../../../contracts/report-history.ts'
import { recordReceipt } from '../../../contracts/records.ts'
import { Failure } from '../identity/service.ts'
import { invalid, missing, type Access, type Context } from '../records/store.ts'
import { isReportBaseline, resolveReportCitation, type ReportBaseline } from './history-pins.ts'
import { readReportFacts, type ReportSelection } from './read.ts'

export { isReportBaseline, mapReportTargets, type ReportBaseline, type ReportTarget } from './history-pins.ts'

const closed = { additionalProperties: false }
const version = recordReceipt.properties.version
const body = reportEdit.properties.body
export { reportEdit, reportRestore, type ReportEdit, type ReportRestore, type ReportReceipt }
const revision = T.Object({ version, body, restores: T.Union([version, T.Null()]) }, closed)
export type ReportRevision = Readonly<Static<typeof revision>>
export type ReportAccess = Pick<Access, 'actor' | 'db'>
export type ReportWrite = ReportAccess & Pick<Context, 'operation'>
export type StoredReport = Readonly<{
  spaceId: string
  reportId: string
  baseline: ReportBaseline
  revision: ReportRevision
}>

// All callbacks use the caller's existing account-locked transaction with RLS.
// The route wraps writes in records/store.command; only ReportReceipt is replayed.
// Read joins the one immutable baseline to the exact requested version (default
// head). Return null for missing or inaccessible rows. Never scope by the
// historical author: K7 may have remapped that author to a non-login identity.
// Store ctx.actor.id, ctx.operation and a DB timestamp on every new revision.
// Create inserts BOTH rows. Append must compare the head and insert atomically,
// returning false only on a lost race. No UPDATE or overwrite of prior rows.
//
// DB keys (all under current_space() RLS, SELECT/INSERT only):
//   baseline PK(space_id, report_id) with snapshot v1 and ordered targets.
//   versions PK(space_id, report_id, version), UNIQUE(space_id, operation_id),
//     FK to baseline, FK(space_id, author_id) to space_authors, committed_at
//     timestamptz, and same-report FKs for version - 1 (null on v1) and restores.
//     v1 has empty body. A restore copies the exact body of a pre-head version.
//   Index the ordered pins for deletion/undo protection and K7 reconciliation.
//     Both R and M pin a revision, M also pins a measurement. A pins an event
//     sequence, with a separate nullable adopted revision in that prefix.
export interface ReportHistoryStore {
  create(ctx: ReportWrite, reportId: string, baseline: ReportBaseline, first: ReportRevision): Promise<void>
  read(ctx: ReportAccess, reportId: string, version?: number): Promise<StoredReport | null>
  append(ctx: ReportWrite, reportId: string, baseVersion: number, next: ReportRevision): Promise<boolean>
}

function conflict() {
  return new Failure(409, 'VERSION_CONFLICT')
}

function validText(text: string) {
  return !/[\u0000\p{Cs}]/u.test(text)
}

function validRevision(value: unknown): value is ReportRevision {
  return Check(revision, value) && validText(value.body) &&
    (value.version === 1 ? value.body === '' && value.restores === null :
      value.restores === null || value.restores < value.version - 1)
}

// K7 supplies each report's plain revision payloads in ascending order,
// independently of the actor, operation and timestamp envelope.
export function isReportRevisionChain(baseline: ReportBaseline, rows: readonly unknown[]): rows is readonly ReportRevision[] {
  if (!isReportBaseline(baseline) || !Array.isArray(rows) || !rows.length) return false
  const codes = citationCodes(baseline)
  for (const [i, row] of rows.entries()) {
    if (!validRevision(row) || row.version !== i + 1 || !validCitations(row.body, codes) ||
        (row.restores !== null && row.body !== rows[row.restores - 1].body)) return false
  }
  return true
}

function citationCodes(baseline: ReportBaseline) {
  return new Set(baseline.snapshot.citations.map(c => c.code))
}

// Human notes can contain dates, counts and measurements. Only the frozen
// snapshot supplies statistics. Mask exact local codes in the original text
// first, so a lookalike cannot become a valid citation through normalization.
function validCitations(text: string, codes: ReadonlySet<string>) {
  const token = /(?<![\w-])[RMA]-[1-9]\d*(?![\w-]|\p{N}|[.．]\p{N})/gu
  const rest = text.replace(token, code => codes.has(code) ? ' ' : code)
  // Reserve the single-letter, hyphenated namespace. A1, NMR-12 and a
  // separate signed quantity following a unit (0.1 M −1.5 V) are prose.
  const candidate = /(?<![a-z])[rma](?:\p{Dash}+\s*|\s+\p{Dash}+\s+)\p{N}/iu
  return !candidate.test(rest.normalize('NFKC').replace(/\p{Cf}/gu, ''))
}

function validateScope(ctx: ReportAccess) {
  if (!Check(id, ctx.actor.spaceId) || !Check(id, ctx.actor.id)) throw missing()
}

function writing(ctx: ReportWrite) {
  validateScope(ctx)
  if (!Check(id, ctx.operation)) throw invalid()
}

export function createReportHistory(store: ReportHistoryStore) {
  async function load(ctx: ReportAccess, reportId: string, at?: number) {
    validateScope(ctx)
    if (!Check(id, reportId) || (at !== undefined && !Check(version, at))) throw invalid()
    const row = await store.read(ctx, reportId, at)
    if (!row || row.spaceId !== ctx.actor.spaceId || row.reportId !== reportId ||
        !validRevision(row.revision) || (at !== undefined && row.revision.version !== at) ||
        !isReportBaseline(row.baseline) || !validCitations(row.revision.body, citationCodes(row.baseline))) throw missing()
    return row
  }

  // For trusted callers that read and freeze inside the same transaction.
  async function create(ctx: ReportWrite, selection: ReportSelection): Promise<ReportReceipt> {
    writing(ctx)
    const { snapshot, targets } = await readReportFacts(ctx, selection)
    return freeze(ctx, { snapshot, targets })
  }

  // HTTP may use only a previously issued, server-owned pair. Creating the
  // first revision also rechecks the visibility of every pin in this transaction.
  async function freeze(ctx: ReportWrite, baseline: ReportBaseline): Promise<ReportReceipt> {
    writing(ctx)
    if (!isReportBaseline(baseline)) throw new Error('INVALID_REPORT_BASELINE')
    const reportId = randomUUID()
    await store.create(ctx, reportId, baseline, { version: 1, body: '', restores: null })
    return { reportId, version: 1 }
  }

  async function read(ctx: ReportAccess, reportId: string, at?: number) {
    const { baseline, revision: { version, body, restores } } = await load(ctx, reportId, at)
    // Only the presentation version changes. The independently authored prose
    // is never merged into statements, selection, citations or comparison rows.
    return { reportId, version, body, restores, snapshot: { ...structuredClone(baseline.snapshot), version } }
  }

  async function append(ctx: ReportWrite, reportId: string, baseVersion: number,
    change: { body: string } | { fromVersion: number }): Promise<ReportReceipt> {
    const current = await load(ctx, reportId)
    if (current.revision.version !== baseVersion) throw conflict()
    const version = baseVersion + 1
    const restores = 'fromVersion' in change ? change.fromVersion : null
    let body: string
    if ('body' in change) {
      body = change.body
    } else {
      if (change.fromVersion >= baseVersion) throw invalid()
      const prior = await load(ctx, reportId, change.fromVersion)
      if (!same(prior.baseline, current.baseline)) throw missing()
      body = prior.revision.body
    }
    const next = { version, body, restores }
    if (!validRevision(next) || !validCitations(body, citationCodes(current.baseline))) throw invalid()
    if (!await store.append(ctx, reportId, baseVersion, next)) throw conflict()
    return { reportId, version }
  }

  async function edit(ctx: ReportWrite, reportId: string, input: ReportEdit) {
    writing(ctx)
    if (!Check(reportEdit, input) || !validText(input.body)) throw invalid()
    return append(ctx, reportId, input.baseVersion, { body: input.body })
  }

  async function restore(ctx: ReportWrite, reportId: string, input: ReportRestore) {
    writing(ctx)
    if (!Check(reportRestore, input)) throw invalid()
    return append(ctx, reportId, input.baseVersion, { fromVersion: input.fromVersion })
  }

  async function citation(ctx: ReportAccess, reportId: string, at: number, code: string) {
    if (!Check(version, at) || typeof code !== 'string' || !/^[RMA]-[1-9][0-9]{0,3}$/.test(code)) throw invalid()
    const { baseline } = await load(ctx, reportId, at)
    return resolveReportCitation(ctx.db, baseline, code)
  }

  return { create, freeze, read, edit, restore, citation }
}
