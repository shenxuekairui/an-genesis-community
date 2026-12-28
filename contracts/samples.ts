import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { sourceRef } from './records.ts'

const closed = { additionalProperties: false }
const version = sourceRef.properties.version
const text = (maxLength: number) => T.String({ minLength: 1, maxLength, pattern: '\\S' })
const reason = text(4096)
const data = { label: text(256), state: text(2048) }
const value = T.Object(data, closed)
export const sampleRef = T.Object({ sampleId: id, version }, closed)
const base = sampleRef
export const sampleCommand = T.Union([
  T.Object({ action: T.Literal('create'), value }, closed),
  T.Object({ action: T.Union([T.Literal('change'), T.Literal('transfer')]), base, value, reason }, closed),
  T.Object({ action: T.Literal('consume'), base, confirmed: T.Literal(true), reason }, closed),
  T.Object({ action: T.Literal('restore'), base, fromVersion: version, reason }, closed),
  T.Object({ action: T.Literal('split'), parent: sampleRef, children: T.Array(value, {
    minItems: 1, maxItems: 128,
  }) }, closed),
  T.Object({ action: T.Literal('combine'), parents: T.Array(sampleRef, {
    minItems: 2, maxItems: 128,
  }), value }, closed),
])
export const sampleState = T.Object({
  ...sampleRef.properties, eventId: id, ...data, consumed: T.Boolean(),
}, closed)
export const sampleEvent = T.Object({
  eventId: id, command: sampleCommand, outputs: T.Array(sampleState, { minItems: 1, maxItems: 128 }),
}, closed)
export type SampleRef = Static<typeof sampleRef>
export type SampleCommand = Static<typeof sampleCommand>
export type SampleState = Static<typeof sampleState>
export type SampleEvent = Static<typeof sampleEvent>
export const sampleQuery = T.Object({
  after: T.Optional(id), limit: T.Optional(T.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })),
}, closed)
export const samplePage = T.Object({
  items: T.Array(sampleState, { maxItems: 100 }), next: T.Union([id, T.Null()]),
}, closed)
export type SampleQuery = Static<typeof sampleQuery>
export type SamplePage = Static<typeof samplePage>

function safe(s: string) {
  return !/[\u0000\uD800-\uDFFF]/u.test(s)
}

function valid(data: { label: string, state: string }) {
  // These two fields also appear verbatim on K4 trace nodes.
  return [data.label, data.state].every(s =>
    !/[\p{Cc}\p{Cs}\u2028-\u202E\u2066-\u2069]/u.test(s) && /[^\s\p{Cf}]/u.test(s))
}

export function isSampleCommand(input: unknown): input is SampleCommand {
  if (!Check(sampleCommand, input)) return false
  if ('reason' in input && !safe(input.reason)) return false
  if ('value' in input && !valid(input.value)) return false
  switch (input.action) {
    case 'combine': return new Set(input.parents.map(p => p.sampleId)).size === input.parents.length
    case 'split': return input.children.every(valid)
    case 'restore': return input.fromVersion < input.base.version
    default: return true
  }
}

export function isSampleState(input: unknown): input is SampleState {
  return Check(sampleState, input) && valid(input) && input.sampleId !== input.eventId &&
    (!input.consumed || input.version > 1)
}

export function isSampleEvent(input: unknown): input is SampleEvent {
  if (!Check(sampleEvent, input) || !isSampleCommand(input.command)) return false
  const { command, outputs, eventId } = input
  if (outputs.length !== (command.action === 'split' ? command.children.length : 1)) return false
  const ids = new Set<string>()
  if (command.action === 'split') ids.add(command.parent.sampleId)
  if (command.action === 'combine') for (const p of command.parents) ids.add(p.sampleId)
  if (ids.has(eventId)) return false
  return outputs.every((row, i) => {
    if (!isSampleState(row) || row.eventId !== eventId || ids.has(row.sampleId)) return false
    ids.add(row.sampleId)
    if ('base' in command) {
      if (row.sampleId !== command.base.sampleId || row.version !== command.base.version + 1) return false
    } else if (row.version !== 1) return false
    const expected = command.action === 'split' ? command.children[i] : 'value' in command ? command.value : undefined
    return row.consumed === (command.action === 'consume') &&
      (!expected || (expected.label === row.label && expected.state === row.state))
  })
}
