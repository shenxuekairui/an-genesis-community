import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  isSampleCommand, isSampleEvent, isSampleState, type SampleCommand, type SampleEvent,
  type SampleRef, type SampleState,
} from '../../../contracts/samples.ts'

type Heads = ReadonlyMap<string, SampleState>

export function sampleInputs(command: SampleCommand): SampleRef[] {
  if ('base' in command) return [command.base]
  if (command.action === 'split') return [command.parent]
  return command.action === 'combine' ? command.parents : []
}

function derive(command: SampleCommand, heads: Heads, prior: SampleState | undefined,
  eventId: string, newId: (index: number) => string): SampleEvent {
  const current = sampleInputs(command).map(ref => {
    const state = heads.get(ref.sampleId)
    if (!isSampleState(state) || state.sampleId !== ref.sampleId) throw new Error('SAMPLE_NOT_FOUND')
    if (state.version !== ref.version) throw new Error('VERSION_CONFLICT')
    if (state.consumed && command.action !== 'restore') throw new Error('SAMPLE_CONSUMED')
    return state
  })
  let outputs: SampleState[]
  if ('base' in command) {
    const head = current[0]!
    let value = head
    if (command.action === 'restore') {
      if (!isSampleState(prior) || prior.sampleId !== head.sampleId ||
        prior.version !== command.fromVersion || prior.consumed) throw new Error('INVALID_SAMPLE_RESTORE')
      value = prior
    }
    const { label, state } = 'value' in command ? command.value : value
    outputs = [{ eventId, sampleId: head.sampleId, version: head.version + 1, label, state,
      consumed: command.action === 'consume' }]
  } else {
    // Derivation never changes a parent's identity, state or consumption.
    const values = command.action === 'split' ? command.children : [command.value]
    outputs = values.map(({ label, state }, i) => {
      const sampleId = newId(i)
      if (heads.has(sampleId)) throw new Error('DUPLICATE_SAMPLE')
      return { eventId, sampleId, version: 1, label, state, consumed: false }
    })
  }
  const result = { eventId, command, outputs }
  if (!isSampleEvent(result)) throw new Error('INVALID_SAMPLE_EVENT')
  return result
}

export function planSamples(input: unknown, heads: Heads, prior?: SampleState): SampleEvent {
  if (!isSampleCommand(input)) throw new Error('INVALID_SAMPLE_COMMAND')
  return derive(structuredClone(input), heads, prior, randomUUID(), () => randomUUID())
}

// Replay in the original per-space append order. Materialized heads alone
// cannot prove whether a parent was already consumed when a child was born.
export function isSampleHistory(events: unknown): events is SampleEvent[] {
  if (!Array.isArray(events) || !events.length) return false
  const heads = new Map<string, SampleState>()
  const versions = new Map<string, SampleState[]>()
  const ids = new Set<string>()
  for (const event of events) {
    if (!isSampleEvent(event) || ids.has(event.eventId) || heads.has(event.eventId)) return false
    const { command, outputs, eventId } = event
    const prior = command.action === 'restore' ? versions.get(command.base.sampleId)?.[command.fromVersion - 1] : undefined
    ids.add(eventId)
    try {
      const expected = derive(command, heads, prior, eventId, i => outputs[i]!.sampleId)
      if (!isDeepStrictEqual(expected, event)) return false
    } catch { return false }
    for (const row of outputs) {
      if (ids.has(row.sampleId)) return false
      heads.set(row.sampleId, row)
      if (row.version === 1) versions.set(row.sampleId, [])
      versions.get(row.sampleId)!.push(row)
    }
  }
  return true
}
