import { containsMethodPath } from './method-path.ts'
import { Type as T, type Static } from '@sinclair/typebox'
import { Equal } from '@sinclair/typebox/value'
import { templateSnapshot, isTemplateSnapshot, type TemplateSnapshot } from './template.ts'
import { id } from './identity.ts'
import type { TemplateVersion } from './template-version.ts'
import type { WorkflowDetail } from './workflows.ts'

const closed = { additionalProperties: false }
const version = templateSnapshot.properties.version
const groups = T.Integer({ minimum: 1, maximum: 20 })
// Internal pins in the order of *retained* steps with an experiment. Each
// immutable template version owns its complete ordered field version list.
// Never pass these IDs to the pure renderer.
const experiments = T.Array(T.Object({ templateId: id, version }, closed), { maxItems: 256 })
export const saveMethod = T.Object({
  version, snapshot: templateSnapshot, approved: T.Literal(true), experiments,
}, closed)
export const startPlan = T.Object({ version, groups }, closed)
export const methodBinding = T.Union([
  T.Object({ kind: T.Literal('template'), snapshot: templateSnapshot, experiments: T.Optional(experiments) }, closed),
  T.Object({ kind: T.Literal('plan'), snapshot: templateSnapshot, experiments: T.Optional(experiments), groups,
    code: T.String({ pattern: '^WF-[0-9]{1,12}$' }) }, closed),
])
export type SaveMethod = Static<typeof saveMethod>
export type MethodBinding = Static<typeof methodBinding>

export function experimentStructure(template: TemplateVersion) {
  return {
    experiment: { title: template.content.title.trim(), version: template.version },
    fields: template.content.modules.filter(section => !section.hidden)
      .flatMap(section => section.fields.filter(field => !field.hidden).map(({ definition }) => ({
        label: definition.label.trim(),
        ...(definition.input.kind === 'quantity' ? { unit: definition.input.unit.trim() } : {}),
      }))),
  }
}

// Machine identifiers, paths, contacts and common historical labels must not
// become free-text defaults. The author must separately review generic wording.
export function shareableText(input: string) {
  const text = input.normalize('NFKC')
  return !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ud800-\udfff]/u.test(text) &&
    !/(?:[a-z]:[\\/]|\\|(?:^|[\s(:，。、【「“'"]|\.{1,2}|~)\/\S|:\/\/|@|%[a-f\d]{2}|&#|<[^>]*>)/iu.test(text) &&
    !/(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|(?:WF|R|E|L|S|F|B|P|T)-\d+|\d{4}[-/.年]\d{1,2}[-/.月]\d)/iu.test(text) &&
    !/(?:实测|测得|上次读数|昨日读数|历史读数|测量结果|实测结果)\s*(?:值|结果)?\s*(?:为|约|[:=])?\s*[+−-]?(?:\d|\.\d)/u.test(text)
}

export function pureMethod(value: unknown): value is TemplateSnapshot {
  if (!isTemplateSnapshot(value)) return false
  const safe = (v: unknown): boolean => typeof v === 'string' ? shareableText(v) :
    !v || typeof v !== 'object' || Object.values(v).every(safe)
  return safe(value)
}

// Keep the historical binding validator stable for private reads and K7.
// Re-scan every string before approving a new version or sharing an old one.
export function exportableMethod(input: unknown): input is TemplateSnapshot {
  const safe = (v: unknown): boolean => typeof v === 'string' ? !containsMethodPath(v) :
    !v || typeof v !== 'object' || Object.values(v).every(safe)
  return pureMethod(input) && safe(input)
}

export function methodGraph(snapshot: TemplateSnapshot) {
  return snapshot.steps.map(s => ({
    dependsOn: [...s.dependsOn], ...(s.optional ? { optional: true } : {}),
    ...(s.inputs.length ? { inputs: [...s.inputs] } : {}), ...(s.outputs.length ? { outputs: [...s.outputs] } : {}),
  }))
}

export function validMethodBinding(flow: WorkflowDetail) {
  if (!flow.method) return true
  const { snapshot, kind } = flow.method
  if (!pureMethod(snapshot)) return false
  const pins = flow.method.experiments ?? []
  const linked = snapshot.steps.filter(s => s.experiment)
  if (pins.length !== linked.length || pins.some((p, i) => p.version !== linked[i]!.experiment!.version)) return false
  if (kind === 'plan') {
    const { groups, code } = flow.method
    if (flow.code === code || !flow.graph || snapshot.steps.length * groups > 256) return false
    if (flow.version > 1) return true
    const n = snapshot.steps.length
    const graph = methodGraph(snapshot)
    return flow.title === snapshot.title + ' · 新计划' && flow.question === flow.title &&
      !flow.gaps.length && !flow.todos.length && flow.steps.length === groups * n &&
      flow.steps.every((s, i) => {
        const group = Math.floor(i / n)
        const action = (groups === 1 ? '' : '第 ' + (group + 1) + ' 组 · ') + snapshot.steps[i % n]!.action
        const row = graph[i % n]!
        return Equal(s, { id: s.id, order: i + 1, action, state: 'planned', recordRefs: [] }) &&
          Equal(flow.graph![i], { ...row, dependsOn: row.dependsOn.map(pos => pos + group * n) })
      })
  }
  return snapshot.version === flow.version && flow.title === snapshot.title &&
    flow.question === snapshot.title && !flow.gaps.length && !flow.todos.length &&
    flow.steps.length === snapshot.steps.length && Equal(flow.graph, methodGraph(snapshot)) &&
    flow.steps.every((s, i) => Equal(s, { id: s.id, order: i + 1,
      action: snapshot.steps[i]!.action, state: 'planned', recordRefs: [] }))
}
