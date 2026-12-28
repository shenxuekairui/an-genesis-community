import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import pg from 'pg'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt, SourceRef } from '../../contracts/records.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { withHandoffDesk } from './handoff-web-fixture.ts'

export type FieldScenario = Awaited<ReturnType<typeof seed>>

// The existing host owns the exclusive cluster, synthetic login and Web server.
// Seed only the K3/K5 prerequisites through the same local authenticated API.
// No handoff request is issued here. The session token stays in the page.
async function seed(page: Page, keys: string[]) {
  async function send<T>(path: string, status: number, body?: object, method = 'POST') {
    const operation = randomUUID()
    if (method !== 'GET') keys.push(operation)
    const reply = await page.evaluate(async ({ path, method, body, operation }) => {
      const local = { mode: 'same-origin', redirect: 'error', cache: 'no-store' } as const
      const headers = new Headers()
      if (method !== 'GET') {
        const session = await fetch('/api/v1/session', local)
        const csrf = session.headers.get('x-csrf-token')
        if (!session.ok || !csrf || (await session.json()).aiEnabled !== false) throw Error('Synthetic login required')
        headers.set('x-csrf-token', csrf)
        headers.set('idempotency-key', operation)
        headers.set('content-type', 'application/json')
      }
      const result = await fetch('/api/v1/' + path, {
        ...local, method, headers, ...(body && { body: JSON.stringify(body) }),
      })
      return { status: result.status, data: await result.json() }
    }, { path, method, body, operation })
    assert.equal(reply.status, status, method + ' ' + path)
    return reply.data as T
  }

  async function material(text: string) {
    const { sourceId, version } = await send<SourceReceipt>('sources', 201, { kind: 'text', text })
    return (quote: string): SourceRef => {
      const offset = text.indexOf(quote)
      assert(offset >= 0 && offset === text.lastIndexOf(quote))
      const start = Array.from(text.slice(0, offset)).length
      return { sourceId, version, locator: { kind: 'text', start, end: start + Array.from(quote).length } }
    }
  }

  const paper = await material('S2 🧪 B 组纸本，3 h，−1.40 V，Ag/AgCl。')
  const discussion = await material('S4 B 组讨论摘要，−1.50 V。下次计划调整搅拌条件。')
  const log = await material('S5 人工复核。核对原始日志，B 组维持 −1.40 V。')
  const s2 = paper('−1.40 V'), s4 = discussion('−1.50 V'), s5 = log('核对原始日志，B 组维持 −1.40 V')
  const stirring = '下次计划调整搅拌条件', plan = discussion(stirring)
  const first = await send<RecordReceipt>('records', 201, {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: 'B 组合成试验',
    sourceRefs: [s2, s4, plan, { sourceId: s5.sourceId, version: s5.version }],
  })
  const { recordId, runId } = first
  assert(runId)
  const define = (definition: FieldVersion['definition']) => send<FieldVersion>('field-definitions', 201, { definition })
  const common = { subject: 'B 组', method: '纸本与日志核对' }
  const { fieldVersionId } = await define({ ...common, label: '电位', meaning: '电位', role: 'actual',
    input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl' })
  const planned = await define({ ...common, label: '搅拌', meaning: '搅拌条件', role: 'planned', input: { kind: 'text' } })
  const bindings: RecordBindings = { fields: [
    { fieldVersionId: planned.fieldVersionId, entry: {
      fieldVersionId: planned.fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
      value: { kind: 'text', raw: stirring }, evidence: [plan],
    } },
    { fieldVersionId, entry: {
      fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, runId, reference: 'Ag/AgCl',
      value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [],
    } },
  ] }
  const reading = await send<RecordReceipt>('records/' + recordId, 200, {
    baseVersion: first.version, reason: '登记 B 组已确认电位和下次计划', bindings,
  }, 'PATCH')
  const dispute = await send<RecordReceipt>('review/dispute', 200, {
    target: reading, fieldVersionId, evidence: [s2, s4], reason: 'S4 与 S2 纸本电位不符',
  })
  type Group = { items: RecordReceipt[] }
  const link = await send<Group>('record-commands', 200, {
    action: 'reference', targets: [{ id: recordId, baseVersion: dispute.version }], sourceRefs: [s5],
  })
  assert.equal(link.items.length, 1)
  const upheld = await send<RecordReceipt>('review/uphold', 200, {
    target: link.items[0], fieldVersionId, evidence: [s5], reason: '核对 S5 日志后维持纸本电位',
  })
  const path = 'revisions/' + upheld.revisionId
  const impact = await send<{ blocked: unknown, preview: unknown }>(path + '/impact', 200, undefined, 'GET')
  assert.equal(impact.blocked, null)
  const undo = await send<Group>(path + '/undo', 200, {
    baseVersion: upheld.version, reason: '撤销本次人工核准', preview: impact.preview,
  })
  assert.equal(undo.items.length, 1)
  const undone = undo.items[0]!
  const history = [first, reading, dispute, link.items[0]!, upheld, undone]
  assert.deepEqual(history.map(item => item.version), [1, 2, 3, 4, 5, 6])
  assert(history.every(item => item.recordId === recordId && item.runId === runId))
  assert.equal(new Set(history.map(item => item.revisionId)).size, 6)

  const title = '合成电位核准与撤销'
  const flow: CreateWorkflow = { title, question: '核对两次人工判断的依据',
    steps: [upheld, undone].map(({ version }, i) => ({
      id: randomUUID(), order: i + 1, state: 'done', action: i ? '撤销核准' : '维持原值',
      recordRefs: [{ recordId, version }],
    })),
  }
  const target = await send<WorkflowReceipt>('workflows', 201, flow)
  assert.equal(target.version, 1)
  const locations = [s2, s4, plan, undefined, s5].map(ref => {
    if (!ref) return undefined
    assert(ref.locator?.kind === 'text')
    return '码点 [' + ref.locator.start + ', ' + ref.locator.end + ')'
  })
  return { title, target, locations }
}

// withHandoffDesk clears the ZIP cache, workflows, records and sources. Remove
// our additional dependencies and both review child operations before it does.
async function cleanup(host: WorkflowReceipt, keys: string[]) {
  const owner = new pg.Pool(cluster('test').owner)
  try {
    await transaction(owner, async db => {
      const scope = await db.query<{ space_id: string }>(
        'SELECT space_id FROM workflow_versions WHERE workflow_id=$1 AND version=$2', [host.workflowId, host.version])
      assert.equal(scope.rowCount, 1)
      const space = [scope.rows[0]!.space_id]
      const children = await db.query<{ operation_id: string }>(
        'SELECT operation_id FROM revisions WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
      await db.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
      await db.query('DELETE FROM field_versions WHERE space_id=$1', space)
      await db.query('DELETE FROM runs WHERE space_id=$1', space)
      await db.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
        [space[0], [...keys, ...children.rows.map(row => row.operation_id)]])
    })
  } finally { await owner.end() }
}

export async function withFieldDesk(check: (page: Page, data: FieldScenario) => Promise<void>) {
  await withHandoffDesk(async (page, host) => {
    const keys: string[] = []
    try { await check(page, await seed(page, keys)) }
    finally { await cleanup(host.target, keys) }
  })
}
