import { randomUUID } from 'node:crypto'
import type { Session } from '../../../contracts/core.ts'
import { planRowIntentImport } from '../../../modules/ingest/index.ts'
import { bodyColumn, composeRunBodies, type Conditions } from '../../../web/src/platform/batch-field-conditions.ts'
import { createBatchIdentity } from '../../../web/src/platform/batch-identity.ts'
import { mapBatchPreview, type BatchMapping } from '../../../web/src/platform/batch-mapping.ts'
import {
  buildBatchCommitPlan, deepFreezeBatchCommitPayload, evaluateRawTable, generateClientToken,
  materializeCommitPayload, rowExceptionKey,
} from '../../../web/src/views/batch/batch-state.ts'

// The mapper must account for every column. Two columns allow all three
// interpretations without dropping data or inventing a state or a number.
export const series = [
  ['试片 10 min', 'pending'],
  ['试片 20 min', 'failed'],
  ['试片 30 min', 'not_detected'],
] as const

export const mappings = [
  { rowKind: 'run', body: bodyColumn },
  { rowKind: 'sample', label: '编号', state: '状态' },
  { rowKind: 'reading', label: '编号', status: '状态' },
] as const

function map(session: Session, raw: string, mapping: BatchMapping, edits?: Conditions) {
  const { parsed } = evaluateRawTable(raw, 'tsv')
  const kind = mapping.rowKind
  const selected = new Set(parsed.rows.map((_, i) => i + 2))
  const intent = planRowIntentImport(parsed, kind, { selectedRowNumbers: selected })
  const plan = buildBatchCommitPlan(parsed, kind, selected, new Set(), new Set(), new Set(), false, new Set(), intent)
  const draftId = randomUUID()
  const original = deepFreezeBatchCommitPayload(materializeCommitPayload(
    plan, kind, 'batch-' + draftId, generateClientToken('op'),
  ))
  const payload = edits ? deepFreezeBatchCommitPayload(composeRunBodies(original, parsed, intent, edits)) : original
  const identity = createBatchIdentity({ userId: session.userId, spaceId: session.spaceId, draftId, generation: 1 })
  const ticket = identity.prepare(payload)
  try { return mapBatchPreview(payload, ticket, mapping) }
  finally { identity.reject(ticket) }
}

export function threeRows(session: Session, mapping: BatchMapping) {
  const raw = ['编号\t状态', ...series.map(row => row.join('\t'))].join('\n')
  return map(session, raw, mapping, mapping.rowKind === 'run' ? { common: new Map(), exceptions: new Map() } : undefined)
}

export function currents(session: Session) {
  return map(session, ['名称\t电流\t报告\t单位\t时点', '电流\t−1.40\tquantified\tmA\t10 min',
    '电流\t1.20\tquantified\t\t20 min', '电流\t0.00\tquantified\tmA\t30 min'].join('\n'),
  { rowKind: 'reading', label: '名称', raw: '电流', status: '报告', unit: '单位', timepoint: '时点' })
}

export function formulationRows(session: Session, temperature: string) {
  const raw = ['试样\t环境\t温度\t时间\t方向\t仪器', ...Array.from({ length: 6 },
    (_, i) => '薄膜' + (i + 1) + '\t\t\t\t\t')].join('\n')
  return map(session, raw, { rowKind: 'run', body: bodyColumn }, {
    common: new Map([['环境', '干燥'], ['温度', temperature], ['时间', '5 min'], ['方向', '纵向'], ['仪器', '合成台架']]),
    exceptions: new Map([[rowExceptionKey(4, '温度'), '18 °C']]),
  })
}
