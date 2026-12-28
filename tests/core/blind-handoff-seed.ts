import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { sourceReceipt, type CreateSource } from '../../contracts/core.ts'
import { recordDetail, recordReceipt, type RecordReceipt, type SourceRef } from '../../contracts/records.ts'
import { isWorkflowDetail, workflowReceipt, type CreateWorkflow, type WorkflowReceipt } from '../../contracts/workflows.ts'
import type { Fixture } from './batch-fixture.ts'
import { facts } from './blind-handoff-case.ts'
import type { Scenario } from './handoff-web-fixture.ts'

type Peer = Pick<Fixture, 'app' | 'alpha' | 'origin' | 'owner'>
type Run = RecordReceipt & { runId: string }
const day = (localDate: string) => ({ precision: 'day' as const, localDate })
const pin = ({ recordId, version }: RecordReceipt) => ({ recordId, version })
const suffix = 'PRIVATE_SUFFIX'
const after = 'PRIVATE_AFTER_CUTOFF'

// Only seed the inputs. The signed-in user must still choose, preview and
// confirm the package, and all independent expectations come from the seed.
export async function seedBlind(peer: Peer, host: Scenario, track: (key: string) => void) {
  const { app, alpha, origin, owner } = peer
  const paths = ['NMR_L18/1/fid', 'NMR_L18/1/acqus']
  const forbidden = [...host.forbidden, ...paths, suffix, after]
  async function request(method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object,
    expected = method === 'POST' ? 201 : 200): Promise<unknown> {
    const key = method === 'GET' ? undefined : randomUUID()
    if (key) {
      track(key)
      forbidden.push(key)
    }
    const reply = await app.inject({
      method, url: '/api/v1/' + path, ...(payload && { payload }),
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, ...(key && { 'idempotency-key': key }) },
    })
    assert.equal(reply.statusCode, expected, method + ' ' + path.split('/')[0])
    return reply.json()
  }

  async function source(input: CreateSource) {
    const saved = await request('POST', 'sources', input)
    assert(Check(sourceReceipt, saved) && saved.version === 1)
    return { sourceId: saved.sourceId, version: saved.version }
  }

  const refs: SourceRef[] = []
  for (const text of [facts.s2, facts.s4, facts.s5]) {
    const ref = await source({ kind: 'text', text: text + suffix })
    refs.push({ ...ref, locator: { kind: 'text', start: 0, end: Array.from(text).length } })
  }
  const external: SourceRef[] = []
  for (const locator of paths) external.push(await source({ kind: 'external', locator }))
  refs.push(...external, host.managedRef)
  assert.equal(new Set(refs.map(ref => ref.sourceId)).size, 6)
  forbidden.push(...refs.map(ref => ref.sourceId))

  async function run(body: string, sourceRefs: SourceRef[] = []): Promise<Run> {
    const saved = await request('POST', 'records', {
      kind: 'experiment', execution: 'ended', confirmExecution: true, occurred: day('2026-12-22'), body, sourceRefs,
    })
    assert(Check(recordReceipt, saved) && saved.version === 1 && saved.runId)
    forbidden.push(saved.recordId, saved.revisionId, saved.runId)
    return { ...saved, runId: saved.runId }
  }
  const a = await run(facts.a), b = await run(facts.b, refs), c = await run(facts.c)
  assert.equal(new Set([a.runId, b.runId, c.runId]).size, 3)
  const path = 'records/' + b.recordId
  async function reviseB(previous: Run, changes: object, reason: string): Promise<Run> {
    const saved = await request('PATCH', path, { baseVersion: previous.version, changes, reason })
    assert(Check(recordReceipt, saved) && saved.recordId === b.recordId && saved.runId === b.runId)
    assert(saved.version === previous.version + 1 && saved.revisionId !== previous.revisionId)
    forbidden.push(saved.revisionId)
    return { ...saved, runId: saved.runId }
  }
  const event = { kind: 'return', occurred: day('2026-12-23'), body: facts.returnText, sourceRefs: external }
  const b2 = await reviseB(b, { event }, '登记次日回传')
  const detail = await request('GET', path)
  assert(Check(recordDetail, detail) && detail.revisionId === b2.revisionId && detail.body === facts.b)
  assert(isDeepStrictEqual(detail.sourceRefs, refs) && detail.events.length === 1)
  const { id: eventId, recordedAt: _stamp, ...recorded } = detail.events[0]!
  assert(isDeepStrictEqual(recorded, event))
  forbidden.push(eventId)

  assert.equal(host.target.version, 1)
  const method = await request('POST', 'workflows/' + host.target.workflowId + '/methods', {
    version: 1, snapshot: facts.method, approved: true, experiments: [],
  })
  assert(Check(workflowReceipt, method) && method.version === 1)
  const plan = await request('POST', 'workflows/' + method.workflowId + '/plans', { version: 1, groups: 1 })
  assert(Check(workflowReceipt, plan) && plan.version === 1)
  const workflow = 'workflows/' + plan.workflowId
  const blank = await request('GET', workflow)
  assert(isWorkflowDetail(blank) && blank.version === 1 && blank.workflowId === plan.workflowId)
  assert(blank.method?.kind === 'plan' && blank.method.groups === 1 && isDeepStrictEqual(blank.method.snapshot, facts.method))
  assert(blank.steps.length === 2 && blank.steps.every(step => step.state === 'planned' && !step.recordRefs.length))
  const first = blank.steps[0]!.id, second = blank.steps[1]!.id
  forbidden.push(method.workflowId, plan.workflowId, first, second)
  // Preserve authored reference order independently of public R numbering.
  const records: [Run, Run, Run] = [a, b2, c]
  const changes: CreateWorkflow = {
    title: facts.title, question: facts.question, gaps: [facts.gap], todos: [facts.todo],
    graph: [{ dependsOn: [] }, { dependsOn: [1] }],
    steps: [
      { id: first, order: 1, state: 'done', action: facts.first, recordRefs: records.map(pin) },
      { id: second, order: 2, state: 'done', action: facts.second, recordRefs: [pin(b2)],
        decision: facts.decision, reason: facts.reason },
    ],
  }
  const edited = await request('PATCH', workflow, { baseVersion: 1, changes })
  assert(Check(workflowReceipt, edited) && edited.workflowId === plan.workflowId && edited.version === 2)
  const target: WorkflowReceipt = edited
  // Read only the synthetic commit stamp, never the handoff projection.
  const { rows } = await owner.query<{ code: string, asOf: string }>(`SELECT code,
    to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
    FROM workflow_versions WHERE space_id=$1 AND workflow_id=$2 AND version=2`, [alpha.spaceId, target.workflowId])
  assert(rows.length === 1 && rows[0]!.code === blank.code)
  const stamp = { ...rows[0]!, version: 2 as const }
  // B has the missing original. Its write must still be rejected even when
  // a separate handoff can be explicitly approved without that file.
  async function missingEdit() {
    const rejected = await request('PATCH', path, {
      baseVersion: 2, changes: { body: after }, reason: '缺件时修改正文',
    }, 409)
    assert((rejected as { error?: {code?: string} }).error?.code === 'ATTACHMENT_MISSING')
    assert(isDeepStrictEqual(await request('GET', path), detail))
  }
  async function revise() {
    const address = 'records/' + a.recordId
    const saved = await request('PATCH', address, { baseVersion: 1, changes: { body: after }, reason: '预览后修改甲组正文' })
    assert(Check(recordReceipt, saved) && saved.runId === a.runId && saved.recordId === a.recordId && saved.version === 2)
    const head = await request('GET', address)
    assert(Check(recordDetail, head) && head.revisionId === saved.revisionId && head.body === after)
    forbidden.push(saved.revisionId)
  }
  const afterRecovery = () => reviseB(b2, { body: after }, '原件恢复后更新乙组正文')
  return { target, stamp, records, forbidden, revise, missingEdit, afterRecovery }
}
