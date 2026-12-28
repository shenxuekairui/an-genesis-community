import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'

const closed = { additionalProperties: false }
const label = T.String({ pattern: '\\S' })
const positive = T.Integer({ minimum: 1, maximum: 2147483647 })
const roles = T.Array(label)
const field = T.Object({
  label, unit: T.Optional(label),
  proposed: T.Optional(T.Object({
    role: T.Literal('planned'), value: T.Union([label, T.Number(), T.Boolean()]),
  }, closed)),
}, closed)

const step = T.Object({
  action: label, optional: T.Boolean(), dependsOn: T.Array(positive, { uniqueItems: true }),
  inputs: roles, outputs: roles, fields: T.Array(field), rule: T.Optional(label),
  experiment: T.Optional(T.Object({ title: label, version: positive }, closed)),
}, closed)

// Renderer input only. The service builds this allowlist from approved text and
// explicitly selected planned conditions. It must never pass through raw steps.
export const templateSnapshot = T.Object({
  scope: T.Literal('method'), execution: T.Literal('planned'),
  title: label, version: positive, steps: T.Array(step, { minItems: 1 }),
}, closed)

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type TemplateSnapshot = Immutable<Static<typeof templateSnapshot>>
export type RenderTemplate = (snapshot: TemplateSnapshot) => string

// Indices are 1-based within this snapshot. Display order is independent of
// dependency order. A non-recursive walk also handles long chains.
export function isTemplateSnapshot(value: unknown): value is TemplateSnapshot {
  if (!Check(templateSnapshot, value)) return false
  const { steps } = value
  const following = steps.map(() => [] as number[])
  const waiting = steps.map(step => step.dependsOn.length)
  const ready: number[] = []
  for (const [position, step] of steps.entries()) {
    if (!step.dependsOn.length) ready.push(position)
    for (const number of step.dependsOn) {
      const next = following[number - 1]
      if (!next) return false
      next.push(position)
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const target of following[ready[i]!]!) {
      const left = waiting[target]! - 1
      waiting[target] = left
      if (left === 0) ready.push(target)
    }
  }
  return ready.length === steps.length
}
