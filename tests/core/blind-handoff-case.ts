// Approved synthetic material for the offline handoff exercise. The public
// projection below is fixed before opening the export screen. No ZIP or
// preview supplies a record, an excerpt, a display label or the cutoff.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { HandoffInput } from '../../contracts/handoff-input.ts'
import type { RecordReceipt } from '../../contracts/records.ts'

const method: NonNullable<HandoffInput['method']> = {
  scope: 'method', execution: 'planned', title: '电解与回传复核', version: 1,
  steps: [
    { action: '分组电解', optional: false, dependsOn: [], inputs: [], outputs: [], fields: [] },
    { action: '核对设定与回传', optional: false, dependsOn: [1], inputs: [], outputs: [], fields: [] },
  ],
}
export const facts = {
  method, title: '三组电解与核磁回传', question: '三组电解的检测进度如何，B 组应采用哪个电位？',
  a: 'E-017 A 组，L-17。电解 3 h，待检测。未记录气泡情况。',
  b: 'E-018 B 组，L-18。电解 3 h，观察到气泡，原因未定。',
  c: 'E-019 C 组，L-19。电解 3 h，待检测。未记录气泡情况。',
  s2: 'S2 纸本记录，B 组相对 Ag/AgCl 为 −1.40 V。',
  s4: 'S4 讨论摘录，B 组写为 −1.50 V。建议下一轮改变搅拌条件。',
  s5: 'S5 运行日志，仪器设定为 −1.40 V，相对 Ag/AgCl。',
  returnText: 'L-18 核磁数据已收到，待定量。F1 为原始信号 fid，F2 为采集参数 acqus。两者按此顺序仅引用原设备位置。',
  first: '对照三组电解记录', second: '复核 B 组电位与回传',
  decision: 'D1 采用 B 组相对 Ag/AgCl 的 −1.40 V。',
  reason: 'S2 与 S4 表述冲突，核对 S5 后确认仪器设定与纸本一致。',
  gap: '三组均无已确认产率，暂不能比较。',
  todo: '请记录人补交缺失原件，完成 A、C 检测及 B 组定量。',
}

type Stamp = { code: string, version: number, asOf: string }
export function blindCase(receipts: RecordReceipt[], stamp: Stamp, chosen: Buffer) {
  assert.equal(stamp.version, 2)
  assert.deepEqual(receipts.map(row => row.version), [1, 2, 1])
  assert(receipts.every(row => !!row.runId))
  assert.equal(new Set(receipts.map(row => row.runId)).size, 3)
  const ids = receipts.map(row => row.recordId)
  assert.equal(new Set(ids).size, 3)
  // Labels follow the sorted revision identities, not creation or step order.
  const sorted = [...ids].sort()
  const label = (i: number) => 'R-0' + (sorted.indexOf(ids[i]!) + 1)
  const A = label(0), B = label(1), C = label(2)
  const ref = (n: number) => ({ code: 'S-0' + n, version: 1 })
  const mapping = {
    records: { A, B, C }, decisionStep: 2,
    sources: { S2: ref(1), S4: ref(2), S5: ref(3), F1: ref(4), F2: ref(5) },
    missing: { ...ref(6), slot: 1 },
  }
  const text = [facts.s2, facts.s4, facts.s5].map((excerpt, i) => ({
    ...ref(i + 1), status: 'text' as const, excerpt, location: '码点 [0, ' + Array.from(excerpt).length + ')',
  }))
  const external = [4, 5].map(n => ({ ...ref(n), status: 'external' as const }))
  const rows: HandoffInput['process']['records'] = sorted.map((id, i) => {
    const position = ids.indexOf(id)
    const b = position === 1
    return {
      code: 'R-0' + (i + 1), version: b ? 2 : 1, kind: 'experiment', execution: 'ended',
      occurred: { localDate: '2026-12-22', precision: 'day' }, sections: {}, body: [facts.a, facts.b, facts.c][position]!,
      evidence: b ? [...text, ...external, { ...ref(6), status: 'unselected' }] : [],
      events: b ? [{ kind: 'return', occurred: { localDate: '2026-12-23', precision: 'day' },
        body: facts.returnText, evidence: external }] : [],
    }
  })
  const input: HandoffInput = {
    format: 'an-genesis-handoff-input', version: 1, method, graph: [{ dependsOn: [] }, { dependsOn: [1] }],
    process: {
      scope: 'workflow', ...stamp, title: facts.title, question: facts.question,
      gaps: [facts.gap], todos: [facts.todo], distinctRunCount: 3, records: rows,
      steps: [
        { action: facts.first, state: 'done', records: [A, B, C] },
        { action: facts.second, state: 'done', records: [B], decision: facts.decision, reason: facts.reason },
      ],
    },
    runs: rows.map(({ code }, i) => ({ code: 'RUN-0' + (i + 1), records: [code] })),
    measurements: [], analyses: [],
    sources: [
      ...[1, 2, 3].map(n => ({ ...ref(n), kind: 'text' as const })),
      ...[4, 5].map(n => ({ ...ref(n), kind: 'external' as const })),
      { ...ref(6), kind: 'managed', files: [
        { name: '原件 1', status: 'missing' },
        { name: '原件 2', status: 'included', path: 'files/000001.bin', bytes: chosen.length,
          sha256: createHash('sha256').update(chosen).digest('hex') },
        { name: '原件 3', status: 'unselected' },
      ] },
    ],
  }
  return { input, mapping }
}
