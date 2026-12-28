import type { MethodExtractionSource, MethodSourceStep } from '../views/method/index.ts'
import type { WorkflowPage } from './workflow-client.ts'
import { experimentStructure, type MethodBinding } from '../../../contracts/workflow-method.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'

export type MethodOptions = {
  experiment?: TemplateVersion, rule?: string, field?: string, proposed?: string, inputs?: string, outputs?: string
}

function roles(text: string | undefined, reviewed: readonly string[] = []) {
  return text === undefined ? [...reviewed] : [...new Set(text.split('、').map(s => s.trim()).filter(Boolean))]
}

export function selectedExperiments(method: MethodBinding | undefined, options: MethodOptions[], offsets: readonly number[]) {
  let index = 0
  const previous = method?.kind === 'template'
    ? method.snapshot.steps.map(s => s.experiment ? method.experiments?.[index++] : undefined) : []
  return offsets.flatMap(i => {
    const pin = options[i]?.experiment ?? previous[i]
    return pin ? [{ templateId: pin.templateId, version: pin.version }] : []
  })
}

export function extractionSource(page: WorkflowPage, options: MethodOptions[]): MethodExtractionSource {
  const { detail, snapshot } = page
  const saved = detail.method?.kind === 'template' ? detail.method.snapshot : undefined
  const names = detail.steps.map((_, i) => 'step-' + (i + 1))
  const codes = snapshot.records.map(row => row.code)
  const history = snapshot.records.flatMap(row => [row.body, ...Object.values(row.sections),
    ...row.events.map(e => e.body)]).filter((s): s is string => !!s && s.trim().length >= 4)
  return {
    sourceWorkflowCode: detail.code, sourceWorkflowVersion: detail.version,
    title: saved?.title ?? '通用方法', currentMethodVersion: saved?.version ?? 0,
    // Never take an action from the execution: captions may be the first line of private notes.
    steps: detail.steps.map((_, i): MethodSourceStep => {
      const old = saved?.steps[i], row = detail.graph?.[i], extra = options[i]
      const layout = extra?.experiment ? experimentStructure(extra.experiment) : undefined
      const fields = layout?.fields ?? old?.fields.map(f => ({
        label: f.label, unit: f.unit, plannedCandidate: f.proposed?.value,
      })) ?? []
      return {
        stepId: names[i]!, action: old?.action ?? '操作 ' + (i + 1), optional: row?.optional ?? false,
        dependsOnIds: (row?.dependsOn ?? []).map(n => names[n - 1]!),
        // Execution roles are free text. Only an already reviewed method may seed a role.
        inputs: roles(extra?.inputs, old?.inputs), outputs: roles(extra?.outputs, old?.outputs),
        rule: extra?.rule ?? old?.rule, experiment: layout?.experiment ?? old?.experiment,
        fields: extra?.field?.trim() && !layout && !old?.experiment
          ? [...fields, { label: extra.field.trim(), plannedCandidate: extra.proposed?.trim() || undefined }] : fields,
      }
    }),
    historicalStripped: {
      recordCodes: codes, sampleCodes: [], personalIdentifiers: [], privatePaths: [],
      actualDates: snapshot.records.flatMap(row => row.occurred.localDate ? [row.occurred.localDate] : []),
      attachmentNames: snapshot.records.flatMap(row => row.evidence.map(e => e.code)),
      discussionComments: snapshot.records.filter(row => row.kind === 'discussion').map(row => row.body).filter(Boolean),
      reworkLinks: (detail.graph ?? []).flatMap((s, i) => s.retryOf ? [detail.steps[i]!.id] : []),
    },
    privateDecoys: [detail.workflowId, detail.code, ...history, ...detail.steps.flatMap(s => [
      s.id, ...s.recordRefs.map(r => r.recordId), ...[s.output, s.parameters, s.reason, s.decision]
        .filter((v): v is string => !!v && v.trim().length >= 3),
    ])],
  }
}
