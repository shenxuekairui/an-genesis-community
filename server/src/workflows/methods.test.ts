import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { afterEach, expect, test } from 'vitest'
import { isWorkflowDetail, type WorkflowDetail } from '../../../contracts/workflows.ts'
import { experimentStructure, pureMethod, type SaveMethod } from '../../../contracts/workflow-method.ts'
import { exampleStarterTemplate } from '../../../contracts/record-template-fixture.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import type { PoolClient } from 'pg'
import { planRestoreIds } from '../recovery/restore-ids.ts'
import { readBackupWorkflows, remapWorkflows } from '../recovery/restore-workflows.ts'
import type { Access } from '../records/store.ts'
import { workflowRoutes } from './routes.ts'
import { blankWorkflow, methodMarkdown } from './methods.ts'
import { workflowSupplement } from './workflow-supplement.ts'

const stamp = '2026-12-24T12:00:00.000000Z'
function template(version = 1): SaveMethod['snapshot'] {
  return { scope: 'method', execution: 'planned', version, title: '复核方法',
    steps: ['校验输入', '处理结果'].map((action, i) => ({
      action, optional: false, dependsOn: i ? [1] : [], inputs: ['原料'], outputs: ['产品'],
      fields: [{ label: '温度', unit: 'K', proposed: { role: 'planned', value: 0 } }],
    })) }
}
const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of close.splice(0)) await fn() })

// Real Fastify validation, response serializers, workflow store, command receipts and process projection.
// Stand in only for the authorized database transaction; no sockets or PG.
function fixture(templates: TemplateVersion[] = []) {
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } })
  close.push(async () => { await app.close() })
  const rows: WorkflowDetail[] = []
  const operations = new Map<string, { input: string, result: unknown }>()
  async function query(sql: string, params: unknown[] = []) {
    const key = String(params[0])
    if (sql.includes('FROM operations')) {
      const op = operations.get(key)
      return { rows: !op ? [] : [{ same: op.input === JSON.stringify(params.slice(1)), result: op.result }] }
    }
    if (sql.includes('INSERT INTO operations')) {
      operations.set(key, { input: JSON.stringify(params.slice(1, 3)), result: params[3] })
      return { rows: [] }
    }
    if (sql.includes('max(substr')) return { rows: [{ next: String(rows.length + 1) }] }
    if (sql.includes('INSERT INTO workflow_versions')) {
      rows.push(structuredClone(params[5] as WorkflowDetail))
      return { rows: [] }
    }
    if (sql.includes('FROM workflow_versions WHERE')) {
      const item = rows.findLast(row => row.workflowId === key && (!params[1] || row.version === params[1]))
      return { rows: item ? [{ snapshot: structuredClone(item), version: item.version, committedAt: stamp }] : [] }
    }
    if (sql.includes('FROM workflow_pins')) return { rows: [] }
    if (sql.includes('FROM template_versions')) {
      const snapshot = templates.find(row => row.templateId === key && row.version === params[1])
      return { rows: snapshot ? [{ version: snapshot.version, snapshot }] : [] }
    }
    throw new Error('Unexpected SQL')
  }
  workflowRoutes(app, (_, work) => work({ db: { query }, actor: { id: randomUUID() } } as unknown as Access))
  const post = (url: string, payload: object, operation: string = randomUUID()) =>
    app.inject({ method: 'POST', url, payload, headers: { 'idempotency-key': operation } })
  return { app, rows, post, query }
}

function definition(subject: string): TemplateVersion {
  const content = exampleStarterTemplate()
  const fields = content.modules.flatMap(section => section.fields)
  Object.assign(content, { title: ' 复测 ' })
  Object.assign(fields[3]!.definition, { label: ' 时长 ', subject, input: { kind: 'quantity', unit: ' s ' } })
  const pins = fields.map(({ key }) => ({ key, fieldId: randomUUID(), fieldVersionId: randomUUID(), version: 1 }))
  return { templateId: randomUUID(), version: 1, removed: false, content: structuredClone(content) as TemplateVersion['content'], pins }
}

test('same-name templates pin distinct definitions internally, remap on K7 and never leak IDs in Markdown', async () => {
  const a = definition('样品甲'), b = definition('样品乙')
  const { app, rows, post, query } = fixture([a, b])
  const original = await post('/workflows', { question: '来源', steps: [
    { id: randomUUID(), order: 1, action: '输入', state: 'done', recordRefs: [] },
    { id: randomUUID(), order: 2, action: '输出', state: 'done', recordRefs: [] },
  ] })
  const snapshot = template()
  const layout = experimentStructure(a)
  expect(layout.experiment.title).toBe('复测')
  expect(layout.fields).toContainEqual({ label: '时长', unit: 's' })
  expect(layout).toEqual(experimentStructure(b))
  for (const step of snapshot.steps) Object.assign(step, layout)
  const experiments = [b, a].map(({ templateId, version }) => ({ templateId, version }))
  const input = { version: 1, approved: true, snapshot, experiments }
  const path = '/workflows/' + original.json().workflowId + '/methods'
  const saved = await post(path, input)
  expect(saved.statusCode, saved.body).toBe(201)
  const url = '/workflows/' + saved.json().workflowId
  const detail = (await app.inject(url + '?version=1')).json()
  expect(detail.method.experiments).toEqual(experiments)
  const markdown = (await app.inject(url + '/template?version=1')).json().markdown
  expect(markdown).toContain('复测')
  expect(markdown).not.toMatch(/样品甲|样品乙|[a-f0-9-]{36}|依据/)
  expect((await post(path, { ...input, experiments: experiments.slice(1) })).statusCode).toBe(400)
  expect((await post(url + '/plans', { version: 1, groups: 2 })).statusCode).toBe(201)
  expect(rows[2]?.method?.experiments).toEqual(experiments)
  const authorId = randomUUID()
  const backup = rows.map(snapshot => ({ snapshot, operationId: randomUUID(), authorId, committedAt: stamp }))
  const db = { query: (sql: string, args: unknown[]) => sql.includes('FROM workflow_versions') ?
    { rows: backup } : query(sql, args) } as unknown as PoolClient
  expect(await readBackupWorkflows(db)).toHaveLength(3)
  const plan = planRestoreIds([{ kind: 'actor', id: authorId },
    ...rows.map(row => ({ kind: 'workflow' as const, id: row.workflowId })),
    ...experiments.map(row => ({ kind: 'template' as const, id: row.templateId }))], undefined, {
    operationIds: backup.map(row => row.operationId), stepIds: rows.flatMap(row => row.steps.map(s => s.id)), eventIds: [],
  })
  for (const row of remapWorkflows(plan, backup, [])) {
    if (row.snapshot.method) expect(row.snapshot.method.experiments).toEqual(experiments.map(pin => ({
      ...pin, templateId: plan.remap('template', pin.templateId),
    })))
  }
  const wrongTemplate = {
    ...plan, remap: (kind: Parameters<typeof plan.remap>[0], id: string) =>
      plan.remap(kind, kind === 'template' ? a.templateId : id),
  }
  expect(() => remapWorkflows(wrongTemplate, backup, [])).toThrow('INVALID_RESTORE_WORKFLOWS')
  const changed = structuredClone(backup)
  changed[2]!.snapshot.method!.experiments!.reverse()
  expect(() => remapWorkflows(plan, changed, [])).toThrow('INVALID_RESTORE_WORKFLOWS')
  b.content.title = '版本内容已变化'
  await expect(readBackupWorkflows(db)).rejects.toThrow('INVALID_RESTORE_WORKFLOWS')
})

test('real route saves a separate method, downloads only its structure and pins an older blank plan', async () => {
  const { app, rows, post } = fixture()
  const original = await post('/workflows', { question: 'E-018 L-18 私人讨论', steps: [
    { id: randomUUID(), order: 1, action: '历史实测', output: '私人目录', state: 'aborted', recordRefs: [] },
    { id: randomUUID(), order: 2, action: '重试', state: 'done', recordRefs: [] },
  ] })
  expect(original.statusCode).toBe(201)
  const snapshot = template()
  const payload = { snapshot, approved: true, version: 1, experiments: [] }
  const path = '/workflows/' + original.json().workflowId + '/methods'
  const key = randomUUID()
  const first = await post(path, payload, key)
  expect(first.statusCode, first.body).toBe(201)
  expect((await post(path, payload, key)).json()).toEqual(first.json())
  expect(rows).toHaveLength(2)
  const saved = '/workflows/' + first.json().workflowId
  const detail = (await app.inject(saved + '?version=1')).json()
  expect(isWorkflowDetail(detail)).toBe(true)
  expect(detail.method.snapshot).toEqual(snapshot)
  const file = await app.inject(saved + '/template?version=1')
  expect(file.statusCode).toBe(200)
  expect(file.json().markdown).toContain('未执行')
  expect(file.body).not.toMatch(/E-018|L-18|私人|历史实测|WF-1|workflowId|recordRefs/)
  const next = { ...template(2), title: '方法修订' }
  const revised = await post(saved + '/methods', { ...payload, snapshot: next })
  expect(revised.statusCode, revised.body).toBe(201)
  expect(revised.json().version).toBe(2)
  const plan = await post(saved + '/plans', { version: 1, groups: 2 })
  expect(plan.statusCode, plan.body).toBe(201)
  const url = '/workflows/' + plan.json().workflowId
  const blank = (await app.inject(url + '?version=1')).json() as WorkflowDetail
  expect(blank.method).toEqual({ kind: 'plan', groups: 2, code: detail.code, snapshot })
  expect(blank.graph!.map(row => row.dependsOn)).toEqual([[], [1], [], [3]])
  expect(blank.steps.every(s => s.state === 'planned' && !s.recordRefs.length)).toBe(true)
  expect((await app.inject(url + '/process?version=1')).json()).toMatchObject({ distinctRunCount: 0, records: [] })
  expect((await app.inject(saved + '/template?version=1')).body).toBe(file.body)
  expect((await post(saved + '/plans', { version: 2, groups: 1, runId: randomUUID() })).statusCode).toBe(400)
  expect((await post(path, { ...payload, snapshot: { ...snapshot, title: 'L-18' } })).statusCode).toBe(400)
  for (const text of ['实测值 38.5 mV', '上次测得 4.2 V', '../lab/raw.fid', '实验目录：/private/run.fid', 'P-06', 'T-18']) {
    const tainted = template()
    tainted.steps[0]!.outputs = [text]
    expect((await post(path, { ...payload, snapshot: tainted })).statusCode, text).toBe(400)
  }
  expect(rows).toHaveLength(4)
})

test('pure template validation rejects nested history, locations, machine identifiers and measured values', () => {
  for (const text of ['E-018', 'L-18', 'WF-12', 'e-018', 'c:/lab/raw.txt', 'a@example.test', randomUUID(),
    'https://eln.lab.test', '实测 38.5', '昨日读数 −1.5', '实测值：３８.５', '2026-12-24', '../path/a%20b', 'text\u202e']) {
    const snapshot = template()
    snapshot.steps[1]!.fields[0]!.proposed!.value = text
    expect(pureMethod(snapshot), text).toBe(false)
  }
  const snapshot = template()
  expect(pureMethod({ ...snapshot, source: randomUUID() })).toBe(false)
  expect(pureMethod({ ...snapshot, steps: [{ ...snapshot.steps[0], records: [] }] })).toBe(false)
  expect(pureMethod(snapshot)).toBe(true)
})

test('restore retains the exact template snapshot and rejects a conflicting plan pin', () => {
  const snapshot = template()
  const authorId = randomUUID()
  const rows = [{ kind: 'template', snapshot } as const, { kind: 'plan', code: 'WF-1', groups: 1, snapshot } as const]
    .map((method, i) => {
      const flow: WorkflowDetail = { ...blankWorkflow(method), method, title: i ? '复核方法 · 新计划' : snapshot.title,
        code: 'WF-' + (i + 1), version: 1, workflowId: randomUUID(), gaps: [], todos: [] }
      return { snapshot: flow, authorId, operationId: randomUUID(), committedAt: stamp }
    })
  const plan = planRestoreIds([{ kind: 'actor', id: authorId },
    ...rows.map(row => ({ kind: 'workflow' as const, id: row.snapshot.workflowId }))], undefined, {
    operationIds: rows.map(row => row.operationId), stepIds: rows.flatMap(r => r.snapshot.steps.map(s => s.id)),
    eventIds: [],
  })
  const mapped = remapWorkflows(plan, rows, [])
  const original = rows[0]!.snapshot
  const changed = structuredClone(original)
  changed.method!.snapshot.steps[1]!.fields[0]!.proposed!.value = 1
  expect(isWorkflowDetail(changed)).toBe(true)
  expect(workflowSupplement(changed)).not.toEqual(workflowSupplement(original))
  expect(workflowSupplement(mapped.find(r => r.snapshot.code === 'WF-1')!.snapshot)).toEqual(workflowSupplement(original))
  expect(methodMarkdown(mapped.find(r => r.snapshot.code === 'WF-1')!.snapshot)).toEqual(methodMarkdown(rows[0]!.snapshot))
  const altered = structuredClone(rows[1]!)
  altered.snapshot.method!.snapshot.title = '已替换'
  expect(() => remapWorkflows(plan, [rows[0]!, altered], [])).toThrow('INVALID_RESTORE_WORKFLOWS')
})
