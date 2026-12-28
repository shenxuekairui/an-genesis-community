import { Check, Equal } from '@sinclair/typebox/value'
import {
  handoffBuildRequest, handoffChoices, handoffPreview, handoffPreviewRequest, handoffResult, handoffTarget,
  type AttachmentRef, type FieldGrant, type HandoffFieldChoice, type HandoffBuildRequest, type HandoffChoices,
  type HandoffPreview, type HandoffPreviewRequest, type HandoffResult,
} from '../../../contracts/handoff-export.ts'
import { id } from '../../../contracts/identity.ts'
import { SessionRequestError } from './request-error.ts'

type Transport = (path: string, options: {
  method: 'POST', body: object, signal: AbortSignal, operationId?: string,
}, transfer: { status: 200 | 201, handoffOperation?: (value: string | null) => void }) => Promise<unknown>
type Target = { workflowId: string, version: number }
type Source = HandoffChoices['sources'][number]
type Row = HandoffChoices['records'][number]
type Attempt = { save(signal: AbortSignal): Promise<HandoffResult> }
type Grant = {
  operationId: string, request: HandoffPreviewRequest, deadline: number,
  attempt?: Attempt, dispatched?: boolean, expired?: boolean,
}
// Use elapsed local time from before the request, never server wall time.
// A server eviction or permission change may end the grant even earlier.
export const handoffPreviewLifetime = 15 * 60 * 1000
const maxBytes = 64 * 1024 * 1024
const byteField = { included: 'includedBytes', unselected: 'unselectedBytes', missing: 'missingBytes' } as const

function invalid(): never { throw new SessionRequestError('INVALID_INPUT', 0, false, undefined, 0, false) }
function unexpected(): never { throw new SessionRequestError('INVALID_RESPONSE') }
function stale(): never { throw new SessionRequestError('STALE_PREVIEW', 409, false, undefined, 0, false) }

function checkGrant(grant: Grant) {
  if (grant.expired || (!grant.dispatched && performance.now() >= grant.deadline)) stale()
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

const label = (prefix: string, n: number) => prefix + '-' + String(n).padStart(2, '0')
const sourceKey = ({ code, version }: Pick<Source, 'code' | 'version'>) => code + '/' + version
const slotKey = ({ selectionCode, version, slot }: AttachmentRef) => selectionCode + '/' + version + '/' + slot
export const fieldKey = ({ record, version, slot }: Pick<FieldGrant, 'record' | 'version' | 'slot'>) =>
  [record, version, slot].join('/')
export function allowsQuantity(field: HandoffFieldChoice) {
  return field.canShareQuantity && field.judgment === 'uphold' && field.status === 'confirmed' && !!field.unit &&
    (!field.detection || field.detection === 'quantified')
}

function checkFields(menu: HandoffChoices) {
  if (!menu.fields) return
  const rows = new Map(menu.records.map(row => [row.code, row]))
  const external = new Set(menu.sources.filter(ref => ref.kind === 'external').map(sourceKey))
  const seen = new Set<string>()
  for (const field of menu.fields) {
    const row = rows.get(field.record)
    const { judgment, status } = field
    if (!row || row.kind === 'discussion' || row.version !== field.version || seen.has(fieldKey(field)) ||
        (field.canShareQuantity && !allowsQuantity(field)) ||
        (judgment && (judgment === 'uphold' || judgment === 'undo-dispute') !== (status === 'confirmed'))) unexpected()
    seen.add(fieldKey(field))
    const positions = new Set<number>(), codes = new Set<string>()
    for (const source of field.sources) {
      const original = row.sources[source.position - 1]
      if (!original || sourceKey(original) !== sourceKey(source) || positions.has(source.position) ||
          (judgment && external.has(sourceKey(source)))) unexpected()
      positions.add(source.position)
      codes.add(source.code)
    }
    if ((judgment === 'uphold' || judgment === 'dispute') && codes.size < 2) unexpected()
  }
}

function time(value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) unexpected()
  return date.getTime()
}

// Codes in the complete menu are revision-local. Record repetitions across
// steps and several versions of the same source are both legitimate.
function checkMenu(menu: HandoffChoices, version: number) {
  time(menu.workflow.asOf)
  if (!/^WF-[0-9]{1,12}$/.test(menu.workflow.code) || menu.workflow.version !== version || !menu.steps.length) unexpected()
  const used = new Set<string>()
  for (const [i, step] of menu.steps.entries()) {
    if (step.order !== i + 1 || new Set(step.records).size !== step.records.length) unexpected()
    for (const code of step.records) used.add(code)
  }
  const discussions: string[] = []
  const sources = new Set<string>(), codes = new Set<string>()
  for (const [i, row] of menu.records.entries()) {
    if (row.code !== label('R', i + 1) || !used.delete(row.code) ||
        row.events.some((e, j) => e.order !== j + 1)) unexpected()
    if (row.kind === 'discussion') discussions.push(row.code)
    for (const item of [row, ...row.events]) for (const ref of item.sources) {
      if (!codes.has(ref.code) && ref.code !== label('S', codes.size + 1)) unexpected()
      codes.add(ref.code)
      sources.add(sourceKey(ref))
    }
  }
  if (used.size || !Equal(discussions, menu.discussions) || !Equal([...sources], menu.sources.map(sourceKey)) ||
      menu.sources.some(s => (s.kind === 'managed') !== (s.files > 0))) unexpected()
  checkFields(menu)
}

// A removed event may also appear in another pinned revision of that record.
// The public menu intentionally omits event IDs. Bound only those potentially
// shared occurrences, leaving exact private-ID reconciliation to the server.
function eventKey(row: Row, event: Row['events'][number]) {
  return JSON.stringify([row.kind, event.order, event.kind, event.sources.map(sourceKey)])
}

// Field ordinals belong to the full menu. Public records and each record's
// own evidence positions are compacted after the cut, independently of events.
function selectedFields(menu: HandoffChoices, grants: FieldGrant[], kept: Set<string>, excluded: Set<string>) {
  const wanted = new Map(grants.map(grant => [fieldKey(grant), grant.quantity]))
  if (wanted.size !== grants.length) invalid()
  const fields: { field: HandoffFieldChoice, record: string, positions: Map<number, number>, quantity: boolean }[] = []
  if (!wanted.size) return fields
  const records = new Map<string, { record: string, positions: Map<number, number> }>()
  for (const row of menu.records) {
    if (!kept.has(row.code)) continue
    const positions = new Map<number, number>()
    for (const [index, ref] of row.sources.entries()) {
      if (!excluded.has(sourceKey(ref))) positions.set(index + 1, positions.size + 1)
    }
    records.set(row.code, { record: label('R', records.size + 1), positions })
  }
  for (const field of menu.fields ?? []) {
    const key = fieldKey(field), quantity = wanted.get(key)
    if (quantity === undefined) continue
    const record = records.get(field.record)
    if (!record || (quantity && !allowsQuantity(field)) ||
        field.sources.some(source => !record.positions.has(source.position))) invalid()
    fields.push({ field, ...record, quantity })
    wanted.delete(key)
  }
  if (wanted.size) invalid()
  return fields
}

function scope(menu: HandoffChoices, { selection, selected = [] }: HandoffPreviewRequest) {
  const dropped = new Set(selection.excludeRefs ?? menu.discussions)
  const discussions = new Set(menu.discussions)
  if ([...dropped].some(code => !discussions.has(code)) ||
      (selection.methodVersion !== undefined && selection.methodVersion !== menu.methodVersion) ||
      selection.steps?.some(n => n > menu.steps.length)) invalid()
  const chosen = selection.steps && new Set(selection.steps)
  const orders: number[] = [], kept = new Set<string>()
  for (const step of menu.steps) {
    if (chosen && !chosen.has(step.order)) continue
    const records = step.records.filter(code => !dropped.has(code))
    if (step.records.length && !records.length) continue
    orders.push(step.order)
    for (const code of records) kept.add(code)
  }
  if (!orders.length) invalid()

  const rows = new Map(menu.records.map(row => [row.code, row]))
  const catalog = new Map(menu.sources.map(s => [sourceKey(s), s]))
  const excluded = new Set(selection.excludeSources?.map(sourceKey))
  if ([...excluded].some(key => !catalog.has(key))) invalid()
  const removed = new Set<string>(), aliases = new Map<string, Set<number>>()
  for (const { record, order } of selection.excludeEvents ?? []) {
    const row = rows.get(record), event = row?.events[order - 1]
    if (!row || !event) invalid()
    removed.add(record + '/' + order)
    const key = eventKey(row, event)
    aliases.set(key, (aliases.get(key) ?? new Set<number>()).add(row.version))
  }

  const required = new Map<string, Source>(), possible = new Map<string, Source>()
  const fixedCodes = new Map<string, string>()
  let ambiguous = false
  function add(refs: Row['sources'], certain: boolean) {
    for (const ref of refs) {
      const key = sourceKey(ref)
      if (excluded.has(key)) continue
      // Before the first ambiguous event introduces a new code, even a
      // text-only source can be identified without an attachment manifest.
      if (!ambiguous && !fixedCodes.has(ref.code)) {
        if (!certain) ambiguous = true
        else fixedCodes.set(ref.code, label('S', fixedCodes.size + 1))
      }
      possible.set(key, catalog.get(key)!)
      if (certain) required.set(key, catalog.get(key)!)
    }
  }
  let minEvents = 0, maxEvents = 0, shared = 0, runs = 0, observations = 0
  for (const row of menu.records) {
    if (!kept.has(row.code)) continue
    if (row.kind === 'discussion') shared++
    if (row.kind === 'experiment' || row.kind === 'plan') runs++
    if (row.kind === 'observation' || row.kind === 'measurement') observations++
    add(row.sources, true)
    for (const event of row.events) {
      if (removed.has(row.code + '/' + event.order)) continue
      const versions = aliases.size ? aliases.get(eventKey(row, event)) : undefined
      const certain = !versions || (versions.size === 1 && versions.has(row.version))
      maxEvents++
      if (certain) minEvents++
      add(event.sources, certain)
    }
  }
  for (const ref of selected) {
    const source = possible.get(ref.selectionCode + '/' + ref.version)
    if (source?.kind !== 'managed' || ref.slot > source.files) invalid()
  }
  const fields = selectedFields(menu, selection.fields ?? [], kept, excluded)
  return { orders, records: kept.size, shared, runs, observations, minEvents, maxEvents, required, possible, fields, fixedCodes }
}

function checkPreview(data: HandoffPreview, menu: HandoffChoices, request: HandoffPreviewRequest,
  expected: ReturnType<typeof scope>) {
  const { preview, counts, missing, external, bytes } = data
  if (!!data.documents !== !!request.includeDocuments) unexpected()
  if (!Equal(preview.workflow, menu.workflow) || time(data.generatedAt) < time(menu.workflow.asOf) ||
      data.methodVersion !== (request.selection.methodVersion ?? null) || !Equal(preview.stepOrders, expected.orders) ||
      counts.steps !== expected.orders.length || counts.records !== expected.records || counts.discussions !== expected.shared ||
      counts.distinctRuns > expected.runs || counts.events < expected.minEvents || counts.events > expected.maxEvents ||
      counts.measurements > 4096 || counts.analysisVersions > 4096 ||
      (!counts.distinctRuns && !expected.observations && counts.measurements) ||
      (!counts.distinctRuns && !counts.measurements && counts.analysisVersions) ||
      !data.privateWarnings.length || data.privateWarnings.some(w => !w.trim())) unexpected()

  const exact = counts.events === expected.maxEvents ? expected.possible
    : counts.events === expected.minEvents ? expected.required : undefined
  const required = exact ?? expected.required, possible = exact ?? expected.possible
  if (counts.sources < required.size || counts.sources > possible.size) unexpected()
  // Cropping renumbers sources by first use, including text sources (which
  // have no attachment item). Never match a selection on the cropped code.
  const codes = new Map<string, string>()
  const positions = new Map<string, number>()
  const slots = new Map<string, number>()
  const selected = new Set((request.selected ?? []).map(slotKey))
  const totals = { included: 0, includedBytes: 0, unselected: 0, unselectedBytes: 0, missing: 0, missingBytes: 0, external: 0 }
  if (exact) for (const [key, { code }] of exact) {
    positions.set(key, positions.size)
    if (!codes.has(code)) codes.set(code, label('S', codes.size + 1))
  }
  let previous = -1
  const reverse = new Map<string, string>()
  for (const item of preview.items) {
    const key = item.selectionCode + '/' + item.version
    const source = possible.get(key)
    const ordinal = Number(item.code.slice(2))
    if (!source || source.kind === 'text' || ordinal < 1 || ordinal > counts.sources || item.code !== label('S', ordinal) ||
        (codes.has(source.code) && codes.get(source.code) !== item.code) ||
        (reverse.has(item.code) && reverse.get(item.code) !== source.code)) unexpected()
    if (exact) {
      const position = positions.get(key)!
      if (position < previous) unexpected()
      previous = position
    }
    codes.set(source.code, item.code)
    reverse.set(item.code, source.code)
    const n = (slots.get(key) ?? 0) + 1
    slots.set(key, n)
    if (item.status === 'external') {
      if (source.kind !== 'external' || n !== 1) unexpected()
      totals.external++
      continue
    }
    if (source.kind !== 'managed' || item.slot !== n || item.name !== '原件 ' + n ||
        selected.delete(slotKey(item)) !== (item.status === 'included')) unexpected()
    totals[item.status]++
    totals[byteField[item.status]] += item.bytes
  }
  let visible = 0, optionalText = 0
  for (const [key, source] of possible) {
    if (!required.has(key) && !slots.has(key)) {
      if (source.kind === 'text') optionalText++
      continue
    }
    visible++
    if (source.kind !== 'text' && slots.get(key) !== (source.kind === 'external' ? 1 : source.files)) unexpected()
  }
  if (visible > counts.sources || visible + optionalText < counts.sources || selected.size || !Equal(totals, preview.totals) ||
      !Number.isSafeInteger(totals.includedBytes + totals.missingBytes + totals.unselectedBytes) ||
      missing !== totals.missing || external !== totals.external || bytes <= totals.includedBytes || bytes >= maxBytes) unexpected()

  const disclosed = data.fields ?? []
  if (disclosed.length !== expected.fields.length) unexpected()
  for (const [i, { field, record, positions, quantity }] of expected.fields.entries()) {
    const shown = disclosed[i]!
    // Losing a review proof after cropping may suppress that judgment, never
    // introduce a different one or make a quantity available without it.
    if (shown.record !== record || shown.version !== field.version || shown.role !== field.role ||
        shown.status !== field.status || shown.unit !== field.unit || shown.detection !== field.detection ||
        (shown.judgment && shown.judgment !== field.judgment) || !!shown.quantity !== quantity ||
        (quantity && shown.judgment !== 'uphold') || shown.sources.length !== field.sources.length) unexpected()
    for (const [j, ref] of field.sources.entries()) {
      const source = shown.sources[j]!
      const mapped = codes.get(ref.code)
      const code = expected.fixedCodes.get(ref.code) ?? mapped
      if (!code || (mapped && mapped !== code) || source.code !== code ||
          source.version !== ref.version || source.position !== positions.get(ref.position) ||
          (reverse.has(code) && reverse.get(code) !== ref.code)) unexpected()
    }
  }
}

export function handoffRequests(send: Transport, guard: () => void) {
  const menus = new Map<string, HandoffChoices>()
  const grants = new WeakMap<HandoffPreview, Grant>()
  function active(signal?: AbortSignal) {
    guard()
    signal?.throwIfAborted()
  }
  const key = (target: Target) => target.workflowId + '/' + target.version

  async function choices(target: Target, signal: AbortSignal): Promise<HandoffChoices> {
    active(signal)
    if (!Check(handoffTarget, target)) invalid()
    const body = { ...target }
    const data = await send('/handoffs/choices', { method: 'POST', signal, body: { ...body } }, { status: 200 })
    active(signal)
    if (!Check(handoffChoices, data)) unexpected()
    checkMenu(data, body.version)
    const prior = menus.get(key(body))
    if (prior && !Equal(prior, data)) unexpected()
    menus.set(key(body), freeze(data))
    if (menus.size > 4) menus.delete(menus.keys().next().value!)
    return data
  }

  async function preview(input: HandoffPreviewRequest, signal: AbortSignal): Promise<HandoffPreview> {
    active(signal)
    const deadline = performance.now() + handoffPreviewLifetime
    if (!Check(handoffPreviewRequest, input)) invalid()
    const request = structuredClone(input)
    const { workflowId, version } = request.selection
    const menu = menus.get(key(request.selection)) ?? await choices({ workflowId, version }, signal)
    active(signal)
    const expected = scope(menu, request)
    const header: { operationId: string | null } = { operationId: null }
    const data = await send('/handoffs/preview', { method: 'POST', signal, body: structuredClone(request) },
      { status: 200, handoffOperation: value => { header.operationId = value } })
    active(signal)
    const { operationId } = header
    if (!Check(id, operationId) || !Check(handoffPreview, data)) unexpected()
    checkPreview(data, menu, request, expected)
    const shown = freeze(structuredClone(data))
    if (performance.now() >= deadline) stale()
    grants.set(shown, { operationId, request, deadline })
    return shown
  }

  function discard(shown: HandoffPreview) {
    const grant = grants.get(shown)
    if (grant) grant.deadline = 0
    grants.delete(shown)
  }

  function prepare(shown: HandoffPreview, allowMissing: boolean): Attempt {
    active()
    const grant = grants.get(shown)
    if (!grant || allowMissing !== (shown.missing > 0)) invalid()
    checkGrant(grant)
    if (grant.attempt) return grant.attempt
    const { selection, selected = [] } = grant.request
    const body: HandoffBuildRequest = { selection, selected, preview: shown.preview.token, confirmed: true, allowMissing }
    if (!Check(handoffBuildRequest, body)) invalid()
    const { snapshotId, generatedAt, missing, bytes } = shown
    grant.attempt = command(grant, body, { snapshotId, generatedAt, missing, bytes })
    return grant.attempt
  }

  // A lost receipt needs only the original command and these bounds. Keep
  // neither the preview's reading copies nor its field values in the retry.
  function command(grant: Grant, body: HandoffBuildRequest,
    pin: Pick<HandoffPreview, 'snapshotId' | 'generatedAt' | 'missing' | 'bytes'>): Attempt {
    let sending: AbortSignal | undefined
    let receipt: HandoffResult | undefined
    const attempt: Attempt = {
      async save(signal) {
        active(signal)
        checkGrant(grant)
        if (receipt) return receipt
        if (sending && !sending.aborted) throw new SessionRequestError('BUSY')
        sending = signal
        try {
          grant.dispatched = true
          const data = await send('/handoffs', {
            method: 'POST', signal, body: structuredClone(body), operationId: grant.operationId,
          }, { status: 201 })
          active(signal)
          if (!Check(handoffResult, data) || data.snapshotId !== pin.snapshotId ||
              data.generatedAt !== pin.generatedAt || data.missing !== pin.missing ||
              data.bytes <= pin.bytes || data.bytes > maxBytes) unexpected()
          receipt = freeze(data)
          return receipt
        } catch (error) {
          active(signal)
          // A timeout or malformed receipt may have committed. Only an
          // authoritative expiry ends retries with the original key and body.
          if (error instanceof SessionRequestError && error.status === 409 &&
              error.code === 'STALE_PREVIEW' && !error.retryable) {
            grant.expired = true
            stale()
          }
          throw error
        } finally {
          if (sending === signal) sending = undefined
        }
      },
    }
    return Object.freeze(attempt)
  }

  return { choices, preview, prepare, discard }
}
