import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import {
  isSampleCommand, isSampleEvent, isSampleState, samplePage, sampleRef,
  type SampleCommand, type SampleEvent, type SamplePage, type SampleState,
} from '../../../contracts/samples.ts'

type Value = { label: string, state: string }
export type SampleRelation = { kind: 'split', second: Value } | { kind: 'combine', partner: SampleState | undefined }

export function relationCommand(base: SampleState, first: Value, relation: SampleRelation): SampleCommand | undefined {
  const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })
  const value = ({ label, state }: Value) => ({ label, state })
  if (base.consumed) return
  if (relation.kind === 'split') {
    return { action: 'split', parent: ref(base), children: [value(first), value(relation.second)] }
  }
  const { partner } = relation
  if (!partner || partner.consumed || partner.sampleId === base.sampleId) return
  return { action: 'combine', parents: [ref(base), ref(partner)], value: value(first) }
}
type Write = { method: 'POST', body: SampleCommand, operationId: string }
type Transport = (path: string, options: { signal: AbortSignal } & ({ method: 'GET' } | Write),
  status: 200 | 201) => Promise<unknown>

export function sampleClient(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
) {
  // Historical reads and replayed receipts can prove a version, but only a
  // head read from this binding may be used to start a new change.
  const issued = new WeakMap<SampleState, boolean>()
  const cursors = new Set<string>()
  function remember(state: SampleState, current: boolean) {
    const copy = Object.freeze({ ...state })
    issued.set(copy, current)
    return copy
  }
  function active(signal?: AbortSignal) {
    guard()
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
  }
  function current(base: SampleState, signal?: AbortSignal) {
    active(signal)
    if (!issued.get(base) || base.consumed || base.version >= 2147483647) throw error('INVALID_INPUT')
    return { sampleId: base.sampleId, version: base.version }
  }
  async function request(path: string, options: { method: 'GET' } | Write, signal?: AbortSignal) {
    active(signal)
    const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    try {
      return await transport(path, { ...options, signal: combined }, options.method === 'GET' ? 200 : 201)
    } finally {
      active(signal)
    }
  }
  async function save(command: SampleCommand, operationId: string, signal?: AbortSignal): Promise<SampleEvent> {
    if (!Check(id, operationId) || !isSampleCommand(command)) throw error('INVALID_INPUT')
    const result = await request('/sample-events', { method: 'POST', body: structuredClone(command), operationId }, signal)
    active(signal)
    if (!isSampleEvent(result) || !Equal(result.command, command)) throw error('INVALID_RESPONSE')
    return { ...result, outputs: result.outputs.map(row => remember(row, false)) }
  }
  return Object.freeze({
    signal: lifetime,
    async list(after?: string, signal?: AbortSignal): Promise<SamplePage> {
      active(signal)
      if (after !== undefined && !cursors.has(after)) throw error('INVALID_INPUT')
      const result = await request('/samples' + (after ? '?after=' + after : ''), { method: 'GET' }, signal)
      active(signal)
      if (!Check(samplePage, result)) throw error('INVALID_RESPONSE')
      let previous = after ?? ''
      for (const row of result.items) {
        if (!isSampleState(row) || row.sampleId <= previous) throw error('INVALID_RESPONSE')
        previous = row.sampleId
      }
      if (result.next !== null) {
        if (result.next !== result.items.at(-1)?.sampleId) throw error('INVALID_RESPONSE')
        cursors.add(result.next)
      }
      return { items: result.items.map(row => remember(row, true)), next: result.next }
    },
    async read(sampleId: string, version?: number, signal?: AbortSignal) {
      active(signal)
      if (!Check(id, sampleId) || version !== undefined && !Check(sampleRef.properties.version, version)) {
        throw error('INVALID_INPUT')
      }
      const url = '/samples/' + sampleId + (version === undefined ? '' : '?version=' + version)
      const row = await request(url, { method: 'GET' }, signal)
      active(signal)
      if (!isSampleState(row) || row.sampleId !== sampleId || version !== undefined && row.version !== version) {
        throw error('INVALID_RESPONSE')
      }
      return remember(row, version === undefined)
    },
    async event(state: SampleState, signal?: AbortSignal) {
      active(signal)
      if (!issued.has(state)) throw error('INVALID_INPUT')
      const result = await request('/sample-events/' + state.eventId, { method: 'GET' }, signal)
      active(signal)
      if (!isSampleEvent(result) || result.eventId !== state.eventId ||
          !result.outputs.some(row => Equal(row, state))) throw error('INVALID_RESPONSE')
      return result
    },
    async create(value: Value, operationId: string, signal?: AbortSignal) {
      active(signal)
      return save({ action: 'create', value: { label: value.label, state: value.state } }, operationId, signal)
    },
    async derive(base: SampleState, value: Value, relation: SampleRelation, operationId: string, signal?: AbortSignal) {
      active(signal)
      if (!issued.get(base) || (relation.kind === 'combine' && (!relation.partner || !issued.get(relation.partner)))) {
        throw error('INVALID_INPUT')
      }
      const command = relationCommand(base, value, relation)
      if (!command) throw error('INVALID_INPUT')
      return save(command, operationId, signal)
    },
    async change(base: SampleState, value: Value, reason: string, operationId: string, signal?: AbortSignal) {
      return save({
        action: 'change', base: current(base, signal),
        value: { label: value.label, state: value.state }, reason,
      }, operationId, signal)
    },
    async transfer(base: SampleState, state: string, reason: string, operationId: string, signal?: AbortSignal) {
      const ref = current(base, signal)
      if (typeof state !== 'string' || state.trim() === base.state.trim()) throw error('INVALID_INPUT')
      return save({ action: 'transfer', base: ref, value: { label: base.label, state }, reason }, operationId, signal)
    },
    async consume(base: SampleState, reason: string, confirmed: boolean, operationId: string, signal?: AbortSignal) {
      const ref = current(base, signal)
      if (confirmed !== true) throw error('INVALID_INPUT')
      const result = await save({ action: 'consume', base: ref, confirmed, reason }, operationId, signal)
      active(signal)
      // The consume command carries no editable value. Its receipt must
      // preserve the exact label and state the user reviewed.
      const saved = result.outputs[0]!
      if (saved.label !== base.label || saved.state !== base.state) throw error('INVALID_RESPONSE')
      return result
    },
  })
}
