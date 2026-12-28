import { expect, test } from 'vitest'
import { exampleRestoreEvidence } from '../../contracts/restore-snapshot.ts'
import { checkBackup } from './backup.ts'
import { frame, pin, sample } from './demo.ts'
import type { Inventory } from './inventory.ts'

const key = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const asOf = '2026-12-24T03:00:02.000Z'
const stamp = (second: number) => '2026-12-24T03:00:0' + second + '.000001Z'
const secret = '合成私有正文 A1 在 12 月进行了 3 次复测，见 R-1。'
const meta = (n: number, second = 1) => ({ authorId: key(9), operationId: key(n), committedAt: stamp(second) })
type Report = NonNullable<Inventory['reports']>[number]

function fixture() {
  const { inventory: base, original } = sample()
  const { recordId, revisionId } = base.records.heads[0]!
  const report: Report = {
    reportId: key(10),
    revisions: ['', secret, '合成中间版', secret].map((body, i) => ({
      ...meta(11 + i, i + 2), version: i + 1, body, restores: i === 3 ? 2 : null,
    })),
    baseline: {
      targets: [{ kind: 'record', code: 'R-1', record: { recordId, revisionId, version: 1 } }],
      snapshot: {
        version: 1, title: '实验简报', asOf,
        selection: '手选 1 条记录，含关联测量和输入全部在选区内的分析。仅列结构化数值和状态，正文与原件请查引文。',
        citations: [{ code: 'R-1', label: '笔记 · 日期待补', version: 1 }],
        comparisons: [],
        statements: [
          { kind: 'executed', text: '所选 1 条记录中，按运行去重共开展 0 次（进行中 0，已结束 0，中止 0）。按回传事件去重共 0 次，不按文件或分析版本计数。', refs: ['R-1'] },
          { kind: 'gap', text: '缺少已确认的定量结果，依据不足，无法比较结果高低。', refs: ['R-1'] },
          { kind: 'next', text: '核对缺测项、争议值与选用的分析版本。', refs: ['R-1'] },
        ],
      },
    },
  }
  const inventory: Inventory = { ...base, reports: [report] }
  function verify(evidence?: Uint8Array) {
    // Reframe each edit and recompute both digests so a rejection cannot be
    // attributed to a stale byte count or transport receipt.
    const bytes = frame(JSON.stringify(inventory), original)
    return checkBackup(bytes, pin(bytes), evidence)
  }
  return { report, inventory, verify }
}

// R-1 is frozen at v2. M-1 pins v1. The analysis later changes its selection.
function lineage(chosen = true) {
  const data = fixture()
  const { report: { baseline: { snapshot, targets } }, inventory } = data
  const original = inventory.records.revisions[0]!
  original.snapshot.kind = 'observation'
  const { recordId, revisionId } = original.snapshot
  for (const version of [2, 3]) {
    const second = version === 2 ? 1 : 3
    const next = { ...original.snapshot, revisionId: key(20 + version), version, body: '合成修改 ' + version,
      modifiedAt: new Date(stamp(second)).toISOString() }
    inventory.records.revisions.push({ ...original, snapshot: next, createdAt: stamp(second), action: 'edit',
      operationId: key(30 + version) })
    inventory.records.heads = [structuredClone(next)]
  }
  const record = { recordId, revisionId, version: 1 }
  const measurementId = key(40), analysisId = key(41)
  inventory.measurements = [{ ...meta(42), snapshot: {
    measurementId, record, label: '合成测量', assets: [], readings: [{ label: '积分', status: 'received' }],
  } }]
  const revision = { action: 'revise', analysisId, inputs: { measurementIds: [measurementId], runs: [] },
    label: '合成分析', body: '合成分析意见', readings: [] }
  const select = { action: 'select', analysisId, reason: '合成采用理由' }
  inventory.analysisEvents = [
    { ...meta(43), snapshot: { ...revision, version: 1, baseSequence: 0, sequence: 1 } },
    { ...meta(44, chosen ? 1 : 3), snapshot: { ...select, version: 1, baseSequence: 1, sequence: 2 } },
    { ...meta(45, chosen ? 1 : 3), snapshot: { ...revision, version: 2, baseSequence: 2, sequence: 3 } },
    { ...meta(46, 4), snapshot: { ...select, version: 2, baseSequence: 3, sequence: 4 } },
  ]
  const version = chosen ? 3 : 1
  targets[0] = { code: 'R-1', kind: 'record', record: { recordId, revisionId: key(22), version: 2 } }
  targets.push({ code: 'M-1', kind: 'measurement', measurementId, record: { ...record } },
    { code: 'A-1', kind: 'analysis', analysisId, sequence: version, selectedVersion: chosen ? 1 : null })
  snapshot.citations[0] = { code: 'R-1', label: '观察 · 日期待补', version: 2 }
  snapshot.citations.push({ code: 'M-1', label: '测量 · 合成测量（关联记录第 1 版）', version: 1 },
    chosen ? { code: 'A-1', label: '分析 · 合成分析', version, analysisVersion: 1 } :
      { code: 'A-1', label: '分析 · 未选版', version })
  const refs = ['M-1', 'R-1']
  snapshot.comparisons.push({ metric: '积分', context: '结果 · 对象 未指定 · 方法 未指定 · 缺少共用字段定义，单列 M-1/1',
    rows: [{ subject: 'M-1 读数 1', refs, result: { state: 'received' } }] })
  snapshot.statements.splice(1, 0, chosen
    ? { kind: 'executed', text: '共 2 个分析版本，采用第 1 版。', refs: ['A-1', 'R-1', 'M-1'] }
    : { kind: 'pending', text: '已有 1 个分析版本，未选择采用版，暂不计入。', refs: ['A-1', 'R-1'] },
  { kind: 'pending', text: 'M-1 读数 1 · 积分 · 已收数据待分析', refs })
  if (chosen) snapshot.statements.splice(2, 0, { kind: 'gap', text: '选用分析版没有结构化读数。', refs: ['A-1', 'R-1', 'M-1'] })
  return data
}

test.each([true, false])('a later selection does not change the frozen analysis prefix, adopted=%s', chosen => {
  const { verify } = lineage(chosen)
  expect(verify()).toMatchObject({ status: 'copy-verified', measurements: 1, revisions: 3 })
})

test('the original quantity and canonical value must agree with the pinned field, not a later spelling', () => {
  const { verify, inventory, report: { baseline: { snapshot } } } = lineage()
  const fieldVersionId = key(51)
  inventory.fields = [{ ...meta(52), snapshot: { fieldId: key(50), version: 1, fieldVersionId, definition: {
    label: '浓度', meaning: '浓度', subject: '苹果酸', method: '合成配制', role: 'actual', input: { kind: 'quantity', unit: 'M' },
  } } }]
  inventory.records.revisions[1]!.bindings = { fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, evidence: [],
    value: { kind: 'quantity', unit: 'M', raw: '0.100' },
  } }] }
  const result = { state: 'quantified' as const, role: 'actual' as const, original: '0.100 M',
    value: 100, decision: 'confirmed' as const, disputed: false as const }
  snapshot.comparisons.unshift({ metric: '浓度', context: '实测 · 对象 苹果酸 · 方法 合成配制', unit: 'mM',
    rows: [{ subject: 'R-1', refs: ['R-1'], result }] })
  expect(verify().status).toBe('copy-verified')
  result.value = 101
  expect(verify()).toEqual({ status: 'failed', code: 'REPORT_HISTORY' })
  result.value = 100
  result.original = '0.1 M'
  expect(verify()).toEqual({ status: 'failed', code: 'REPORT_HISTORY' })
})

test('rejects open envelopes, broken edition links, changed restore prose and invalid citations without printing text', () => {
  const cases: ((r: Report) => void)[] = [
    r => { Object.assign(r, { token: secret }) },
    r => { Object.assign(r.baseline, { body: secret }) },
    r => { Object.assign(r.baseline.targets[0]!, { extra: secret }) },
    r => { Object.assign(r.baseline.snapshot.citations[0]!, { body: secret }) },
    r => { Object.assign(r.revisions[1]!, { reason: secret }) },
    r => { r.revisions[0]!.body = secret },
    r => { r.revisions.splice(1, 1) },
    r => { r.revisions[3]!.restores = 3 },
    r => { r.revisions[3]!.body += '改写' },
    r => { r.revisions[2]!.body = secret + ' M-1' },
    r => { r.revisions[2]!.body = secret + ' Ｒ-１' },
    r => { r.revisions[2]!.operationId = r.revisions[0]!.operationId },
    r => { r.revisions[0]!.committedAt = stamp(1) },
    r => { r.baseline.snapshot.version = 2 },
  ]
  for (const mutate of cases) {
    const { report, verify } = fixture()
    mutate(report)
    expect(verify()).toEqual({ status: 'failed', code: expect.stringMatching(/^(INVENTORY|REPORT_HISTORY)$/) })
  }
})

test('rejects a substituted revision, measurement owner, selected version, cutoff or analysis dependency', () => {
  const cases: ((r: Report['baseline']) => void)[] = [
    b => { Object.assign(b.targets[0]!, { record: { recordId: key(1), version: 2, revisionId: key(6) } }) },
    b => { Object.assign(b.targets[1]!, { measurementId: key(98) }) },
    b => { Object.assign(b.targets[1]!, { record: { recordId: key(1), version: 2, revisionId: key(22) } }) },
    b => { b.snapshot.citations[0]!.version++ },
    b => { b.snapshot.asOf = '2026-12-24T03:00:00.001Z' },
    b => { b.snapshot.statements[1]!.refs = ['A-1', 'R-1'] },
    b => { b.snapshot.comparisons[0]!.rows[0]!.refs = ['M-1'] },
    b => {
      b.snapshot.citations[2]!.analysisVersion = 2
      Object.assign(b.targets[2]!, { selectedVersion: 2 })
    },
    b => {
      b.snapshot.citations[2]!.version = 4
      Object.assign(b.targets[2]!, { sequence: 4 })
    },
  ]
  for (const mutate of cases) {
    const { report, verify } = lineage()
    mutate(report.baseline)
    expect(verify()).toEqual({ status: 'failed', code: 'REPORT_HISTORY' })
  }
})

test('A13 links must also match this report, even if both sides agree on an incorrect restore', () => {
  const { verify } = fixture()
  const pair = exampleRestoreEvidence()
  const bytes = () => Buffer.from(JSON.stringify(pair))
  expect(verify(bytes())).toMatchObject({ code: 'EVIDENCE_MISMATCH' })
  const map = { ref: 'ref-5', before: 'obj-5', after: 'obj-15' }
  pair.mapping.push(map)
  for (const side of ['before', 'after'] as const) {
    const view = pair[side], alias = map[side]
    view.objects.push({ alias, ref: map.ref, kind: 'report', current: 4,
      versions: [1, 2, 3, 4].map(version => ({ version, sha256: String(version + 4).repeat(64) })) })
    view.links.push(
      { from: { alias, version: 1 }, to: { alias: pair.mapping[0]![side], version: 1 }, position: 0, relation: 'dependency' },
      { from: { alias, version: 4 }, to: { alias, version: 2 }, position: 0, relation: 'restore' })
    view.counts.objects++
    view.counts.versions += 4
    view.counts.links += 2
  }
  expect(verify(bytes())).toMatchObject({ status: 'copy-verified', reconciliation: 'evidence-matched' })
  for (const view of [pair.before, pair.after]) view.links.at(-1)!.to.version = 1
  expect(verify(bytes())).toEqual({ status: 'failed', code: 'EVIDENCE_MISMATCH' })
})
