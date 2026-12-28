import { Check, Equal } from '@sinclair/typebox/value'
import { isProcessSnapshot } from '../../../contracts/process.ts'
import { isCreateWorkflow, isWorkflowDetail, workflowList, workflowReceipt,
  type CreateWorkflow, type WorkflowDetail, type WorkflowReceipt } from '../../../contracts/workflows.ts'
import type { MarkdownPreview } from '../../../contracts/markdown-export.ts'
import type { WorkflowSnapshot } from '../views/workflow/index.ts'
import type { WebAccess } from './web-access.ts'
import { SessionRequestError } from './session-client.ts'
import { processStepFields } from '../../../contracts/workflow-graph.ts'
import { exportableMethod, type SaveMethod } from '../../../contracts/workflow-method.ts'
import type { TemplateSnapshot } from '../../../contracts/template.ts'
import { renderTemplate } from '../../../modules/render/template/index.ts'

type Pin = { recordId: string, version: number }
export type WorkflowPage = {
  workflowId: string
  detail: WorkflowDetail
  snapshot: WorkflowSnapshot
  pins: ReadonlyMap<string, Pin>
}

// Only a definitive rejection of the write itself can unlock the editor.
// A failed GET after a successful write must retain the original operation key.
export class WorkflowRejection extends Error {}

function verify(ok: boolean): asserts ok {
  if (!ok) throw new SessionRequestError('INVALID_RESPONSE')
}

export function workflowClient(client: NonNullable<WebAccess['client']>, account: WebAccess['account'],
  signal: AbortSignal) {
  const library = client.bindCatalog(account, signal)
  const markdown = client.bindMarkdown(account)

  async function read(receipt: WorkflowReceipt, expected?: CreateWorkflow) {
    if (!Check(workflowReceipt, receipt)) throw new SessionRequestError('INVALID_INPUT')
    const { workflowId, version } = receipt
    const path = '/workflows/' + workflowId
    const query = '?version=' + version
    const detail = await client.request<unknown>(path + query, { signal })
    verify(isWorkflowDetail(detail) && detail.workflowId === workflowId && detail.version === version)
    if (expected) {
      verify(Equal(detail.steps, expected.steps) && Equal(detail.graph, expected.graph) && detail.question === expected.question &&
        detail.title === (expected.title ?? expected.question) && Equal(detail.gaps, expected.gaps ?? []) &&
        Equal(detail.todos, expected.todos ?? []))
    }
    const snapshot = await client.request<unknown>(path + '/process' + query, { signal })
    verify(isProcessSnapshot(snapshot) && snapshot.scope === 'workflow' && snapshot.code === detail.code &&
      snapshot.version === version && snapshot.question === detail.question && snapshot.title === detail.title &&
      snapshot.steps.length === detail.steps.length &&
      Equal(snapshot.gaps.slice(0, detail.gaps.length), detail.gaps) &&
      Equal(snapshot.todos.slice(0, detail.todos.length), detail.todos))
    // Display codes are local to the projection. Resolve single-record exports
    // through the original step references, never the latest record head.
    const pins = new Map<string, Pin>()
    detail.steps.forEach(({ recordRefs }, i) => {
      const { records, ...shown } = snapshot.steps[i]!
      verify(Equal(processStepFields(detail, i), shown) && records.length === recordRefs.length)
      records.forEach((code, j) => {
        const ref = recordRefs[j]!
        verify(!pins.has(code) || Equal(pins.get(code), ref))
        pins.set(code, ref)
      })
    })
    verify(snapshot.records.every(row => pins.get(row.code)?.version === row.version))
    return { workflowId, detail, snapshot, pins }
  }

  return {
    templates: () => client.bindTemplates(account, signal),
    async saveMethod(page: WorkflowPage, snapshot: TemplateSnapshot, experiments: SaveMethod['experiments'],
      operationId: string) {
      if (!exportableMethod(snapshot)) throw new WorkflowRejection('INVALID_INPUT')
      const receipt = await client.request<WorkflowReceipt>('/workflows/' + page.workflowId + '/methods', {
        method: 'POST', body: { version: page.detail.version, snapshot, experiments, approved: true }, operationId, signal,
      })
      const result = await read(receipt)
      const revision = page.detail.method?.kind === 'template'
      verify(result.detail.method?.kind === 'template' && Equal(result.detail.method.snapshot, snapshot) &&
        Equal(result.detail.method.experiments ?? [], experiments) &&
        revision === (result.workflowId === page.workflowId))
      return result
    },
    async startPlan(page: WorkflowPage, groups: number, operationId: string) {
      const method = page.detail.method
      verify(method?.kind === 'template')
      const receipt = await client.request<WorkflowReceipt>('/workflows/' + page.workflowId + '/plans', {
        method: 'POST', body: { version: page.detail.version, groups }, operationId, signal,
      })
      const result = await read(receipt)
      const binding = result.detail.method
      verify(binding?.kind === 'plan' && binding.groups === groups && binding.code === page.detail.code &&
        Equal(binding.snapshot, method!.snapshot) && Equal(binding.experiments, method!.experiments) && result.detail.version === 1 &&
        result.detail.steps.length === groups * page.detail.steps.length &&
        result.detail.steps.every(s => s.state === 'planned' && !s.recordRefs.length) &&
        result.snapshot.distinctRunCount === 0 && !result.snapshot.records.length)
      return result
    },
    async downloadMethod(page: WorkflowPage, format: 'markdown' | 'package' = 'markdown') {
      const { method, version } = page.detail
      if (method?.kind !== 'template' || !exportableMethod(method.snapshot)) throw new WorkflowRejection('INVALID_INPUT')
      const path = '/workflows/' + page.workflowId + '/template?version=' + version
      const file = await client.request<{ markdown: string }>(path, { signal })
      signal.throwIfAborted()
      verify(file.markdown === renderTemplate(method.snapshot))
      let blob: Blob
      if (format === 'package') {
        const { methodPackage } = await import('../../../modules/render/template/method-package.ts')
        signal.throwIfAborted()
        const bytes = await methodPackage(method.snapshot, file.markdown)
        signal.throwIfAborted()
        blob = new Blob([bytes], { type: 'application/zip' })
      } else blob = new Blob([file.markdown], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      try {
        const a = document.createElement('a')
        a.href = url
        a.download = 'template-v' + version + (format === 'package' ? '.zip' : '.md')
        a.click()
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
    },
    async list() {
      const page = await client.request<unknown>('/workflows', { signal })
      verify(Check(workflowList, page))
      return page.items
    },
    records: (cursor?: string) => library.listRecords({ cursor, limit: 30 }, signal),
    async save(body: CreateWorkflow, operationId: string, base?: WorkflowReceipt) {
      if (!isCreateWorkflow(body) || (base && !Check(workflowReceipt, base))) {
        throw new WorkflowRejection('INVALID_INPUT')
      }
      let receipt: unknown
      try {
        receipt = base
          ? await client.request('/workflows/' + base.workflowId, {
            method: 'PATCH', body: { baseVersion: base.version, changes: body }, operationId, signal,
          })
          : await client.request('/workflows', { method: 'POST', body, operationId, signal })
      } catch (error) {
        if (error instanceof SessionRequestError && error.written === false) throw new WorkflowRejection(error.code)
        throw error
      }
      verify(Check(workflowReceipt, receipt) && receipt.version === (base?.version ?? 0) + 1 &&
        (!base || base.workflowId === receipt.workflowId))
      return read(receipt, body)
    },
    read,
    async preview({ workflowId, snapshot, pins }: WorkflowPage, code?: string) {
      const pin = code ? pins.get(code) : undefined
      if (code !== undefined && !pin) throw new SessionRequestError('INVALID_INPUT')
      const view = await markdown.preview({
        kind: pin ? 'record' : 'workflow', targets: [pin?.recordId ?? workflowId],
        versions: [pin?.version ?? snapshot.version], formats: ['markdown'],
        includeFileIds: [], excludeRefs: [], redactions: [],
      }, crypto.randomUUID(), signal)
      verify(view.counts.records === (pin ? 1 : snapshot.records.length) &&
        view.counts.steps === (pin ? 0 : snapshot.steps.length) &&
        (pin !== undefined || view.counts.distinctRuns === snapshot.distinctRunCount))
      return view
    },
    async download(view: MarkdownPreview, allowMissing: boolean, operationId: string) {
      const job = await markdown.confirm(view, allowMissing, operationId, signal)
      await markdown.save(job, signal)
    },
  }
}
