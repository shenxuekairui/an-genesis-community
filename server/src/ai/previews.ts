import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { confirmation, isModelList, isPreviewRequest, renderedInputs, type Confirmation, type ModelOption,
  type ModelPreview, type PreviewRequest, type RenderedInputs } from '../../../contracts/model-preview.ts'
import { reportProseRequest, type ReportProseRequest } from '../../../contracts/report-prose.ts'
import { renderSelections, wireSnapshot } from './render.ts'

// Server-only session identity, derived from authorized() and the deployment
// registry. Neither the transport nor a model can set any of these values.
export type PreviewAuthority = {
  spaceId: string, userId: string, sessionId: string, preferencesVersion: number,
  enabled: boolean, model: ModelOption, deploymentRevision: string,
}
type Reader = Parameters<typeof renderSelections>[2]
type ProseRenderer = (scope: ReportProseRequest) => Promise<RenderedInputs>
type Scope = { purpose: 'materials', request: PreviewRequest } | { purpose: 'prose', request: ReportProseRequest }
type Ticket = Scope & {
  authority: PreviewAuthority, result?: {
    preview: ModelPreview, expires: number, size: number
  }
}
const lifetime = 5 * 60_000
const budget = 64 * 1024 * 1024
const fail = (): never => { throw new Error('PREVIEW_UNAVAILABLE') }

// The report service checks the passage against the saved head. Bind only
// the corresponding contiguous text groups, never an extra prompt or image.
async function renderProse(scope: ReportProseRequest, model: ModelOption, render: ProseRenderer) {
  const { ranges } = scope.selection
  if (!isModelList({ items: [model] }) || model.modelId !== scope.modelId || !model.text ||
      ranges.some(({ start, end }, i) => start >= end || (i > 0 && start < ranges[i - 1]!.end))) return fail()
  const payload = wireSnapshot(await render(structuredClone(scope)))
  if (!Check(renderedInputs, payload) || payload.context !== '' || payload.items.length !== ranges.length ||
      payload.items.some((item, i) => item.kind !== 'text' || /[\u0000\p{Cs}]/u.test(item.text) ||
        Array.from(item.text).length !== ranges[i]!.end - ranges[i]!.start)) return fail()
  return structuredClone(payload)
}

// Ephemeral by design. Restart or eviction requires a fresh, visible
// confirmation. Job idempotency is checked by the host before consuming.
// A second preview in this session supersedes even an unfinished first one.
export function previewStore(now: () => number = Date.now) {
  const tickets = new Map<string, Ticket>()
  function prune() {
    let used = 0
    const time = now()
    for (const [key, entry] of tickets) {
      if (!entry.result) continue
      if (entry.result.expires <= time) tickets.delete(key)
      else used += entry.result.size
    }
    return used
  }

  function invalidate(spaceId: string, beforeVersion = Infinity) {
    for (const [key, { authority }] of tickets) {
      if (authority.spaceId === spaceId && authority.preferencesVersion < beforeVersion) tickets.delete(key)
    }
  }

  function discard(sessionId: string) { tickets.delete(sessionId) }

  // The host needs the original scope to resolve the selected deployment again.
  // This copy cannot redeem a ticket or supply any bytes to an adapter.
  function pendingTicket(sessionId: string, proof: Confirmation) {
    prune()
    const ticket = tickets.get(sessionId)
    const preview = ticket?.result?.preview
    if (!ticket || !preview || preview.previewId !== proof.previewId || preview.scopeDigest !== proof.scopeDigest) {
      return null
    }
    return ticket
  }

  function pending(sessionId: string, proof: Confirmation) {
    const ticket = pendingTicket(sessionId, proof)
    return ticket?.purpose === 'materials' ? structuredClone(ticket.request) : null
  }

  function pendingProse(sessionId: string, proof: Confirmation) {
    const ticket = pendingTicket(sessionId, proof)
    return ticket?.purpose === 'prose' ? structuredClone(ticket.request) : null
  }

  function prepare(authority: PreviewAuthority, request: PreviewRequest, read: Reader, signal: AbortSignal) {
    return issue(authority, { purpose: 'materials', request, read }, signal)
  }

  function prepareProse(authority: PreviewAuthority, request: ReportProseRequest, render: ProseRenderer, signal: AbortSignal) {
    return issue(authority, { purpose: 'prose', request, render }, signal)
  }

  async function issue(authority: PreviewAuthority, input:
    { purpose: 'materials', request: PreviewRequest, read: Reader } |
    { purpose: 'prose', request: ReportProseRequest, render: ProseRenderer }, signal: AbortSignal) {
    const key = authority.sessionId
    tickets.delete(key)
    prune()
    if (signal.aborted || !authority.enabled || tickets.size >= 128 || !key || !authority.deploymentRevision) fail()
    const pinned = wireSnapshot(input.request)
    const bound = structuredClone(authority)
    let ticket: Ticket
    let render: () => Promise<RenderedInputs>
    if (input.purpose === 'prose') {
      if (!Check(reportProseRequest, pinned)) return fail()
      ticket = { purpose: input.purpose, authority: bound, request: pinned }
      render = () => renderProse(pinned, bound.model, input.render)
    } else {
      if (!isPreviewRequest(pinned)) return fail()
      ticket = { purpose: input.purpose, authority: bound, request: pinned }
      render = () => renderSelections(pinned, bound.model, input.read, signal)
    }
    tickets.set(key, ticket)
    try {
      const renderedInputs = await render()
      if (signal.aborted || tickets.get(key) !== ticket) fail()
      const size = Buffer.byteLength(JSON.stringify([pinned, renderedInputs]))
      if (size + prune() > budget) fail()
      const expires = now() + lifetime
      const previewId = randomUUID()
      const scopeDigest = createHash('sha256').update(JSON.stringify([
        previewId, expires, ticket.purpose, ticket.authority, pinned, renderedInputs,
      ])).digest('hex')
      const preview = { previewId, scopeDigest, expiresAt: new Date(expires).toISOString(),
        modelId: ticket.request.modelId, renderedInputs }
      ticket.result = { preview, expires, size }
      return structuredClone(preview)
    } catch {
      if (tickets.get(key) === ticket) tickets.delete(key)
      return fail()
    }
  }

  async function take(current: PreviewAuthority, input: Confirmation,
    recheck: (scope: PreviewRequest) => Promise<boolean>, signal: AbortSignal):
    Promise<{ request: PreviewRequest, renderedInputs: RenderedInputs }> {
    const ticket = tickets.get(current.sessionId)
    if (ticket?.purpose !== 'materials') return fail()
    const renderedInputs = await redeem(ticket, current, input, () => recheck(structuredClone(ticket.request)), signal)
    return { request: ticket.request, renderedInputs }
  }

  async function takeProse(current: PreviewAuthority, input: Confirmation,
    recheck: (scope: ReportProseRequest, rendered: RenderedInputs) => Promise<boolean>, signal: AbortSignal) {
    const ticket = tickets.get(current.sessionId)
    if (ticket?.purpose !== 'prose') return fail()
    const renderedInputs = await redeem(ticket, current, input,
      rendered => recheck(structuredClone(ticket.request), structuredClone(rendered)), signal)
    return { request: structuredClone(ticket.request), renderedInputs }
  }

  // Under the current account lock: refresh host policy and check the pinned
  // versions again, then hand off only the previewed bytes once.
  async function redeem(ticket: Ticket, current: PreviewAuthority, input: Confirmation,
    recheck: (rendered: RenderedInputs) => Promise<boolean>, signal: AbortSignal) {
    const key = current.sessionId
    if (!ticket.result || !current.enabled || !isDeepStrictEqual(ticket.authority, current)) return fail()
    const { preview, expires } = ticket.result
    const proof = wireSnapshot(input)
    if (!Check(confirmation, proof) || proof.previewId !== preview.previewId || proof.scopeDigest !== preview.scopeDigest) {
      return fail()
    }
    if (now() >= expires || signal.aborted) {
      tickets.delete(key)
      return fail()
    }
    try {
      const valid = await recheck(preview.renderedInputs)
      if (valid !== true || signal.aborted || tickets.get(key) !== ticket || now() >= expires ||
          !isDeepStrictEqual(current, ticket.authority)) return fail()
      return preview.renderedInputs
    } catch {
      return fail()
    } finally {
      if (tickets.get(key) === ticket) tickets.delete(key)
    }
  }
  return { prepare, take, pending, prepareProse, takeProse, pendingProse,
    invalidate, discard, prune, clear: () => tickets.clear() }
}
