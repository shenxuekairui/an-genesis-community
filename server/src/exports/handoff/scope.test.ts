import type { PoolClient } from 'pg'
import { expect, test } from 'vitest'
import type { CreateSource } from '../../../../contracts/core.ts'
import { isHandoffInput, type HandoffInput } from '../../../../contracts/handoff-input.ts'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import { renderHandoffDocuments } from '../../../../modules/render/handoff/documents.ts'
import { renderHandoff } from '../../../../modules/render/handoff/index.ts'
import { readHandoffScope, type HandoffSelection } from './scope.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const actor = { spaceId: id(80), id: id(81) }
const target = { workflowId: id(90), version: 4 }
const created = '2026-03-02T00:00:00.000Z'
const asOf = '2026-03-04T00:00:00.123456Z'
const occurred = { precision: 'day', localDate: '2026-03-02' } as const
const source = (n: number, version = 1) => ({ sourceId: id(n), version })
const pin = ({ recordId, version }: RecordDetail) => ({ recordId, version })

function fixture() {
  const discussion: RecordDetail = {
    recordId: id(1), revisionId: id(11), version: 1, kind: 'discussion', execution: 'draft',
    body: '私密诱饵讨论', sections: { todo: '私密诱饵记录待办' }, occurred, filing: 'partial',
    createdAt: created, modifiedAt: created, relatedIds: [], mergedIds: [], mergedInto: null,
    sourceRefs: [source(101)], events: [
      { id: id(21), kind: 'note', occurred, recordedAt: created, body: '私密诱饵事件', sourceRefs: [source(101)] },
    ],
  }
  const first: RecordDetail = {
    ...discussion, recordId: id(2), revisionId: id(12), kind: 'experiment', execution: 'ended', runId: id(32),
    body: '固定初稿', relatedIds: [id(1)], sections: { todo: '复核', materials: '路径 C:\\合成 私密诱饵\\a.txt' },
    sourceRefs: [{ ...source(102), locator: { kind: 'page', page: 1 } }, source(103, 2)],
    events: [{
      id: id(22), kind: 'return', recordedAt: created, occurred, body: '回传甲',
      sourceRefs: [{ ...source(104), locator: { kind: 'text', start: 2, end: 4 } }],
    }],
  }
  const second: RecordDetail = {
    ...first, revisionId: id(13), version: 2, body: '固定修订', modifiedAt: asOf,
    sourceRefs: [{ ...source(102, 2), locator: { kind: 'page', page: 1 } }],
    events: [...first.events, { id: id(23), occurred, kind: 'note', recordedAt: asOf, body: '保留乙' }],
  }
  const other: RecordDetail = {
    ...discussion, recordId: id(3), revisionId: id(14), kind: 'observation', body: '无关记录',
    events: [], sections: { result: '无关结果' }, sourceRefs: [source(105)],
  }
  const flow: WorkflowDetail = {
    ...target, code: 'WF-12', title: '合成流程', question: '如何复测？',
    gaps: ['全局缺项'], todos: ['全局待办'],
    steps: [
      { id: id(41), order: 1, state: 'done', action: '私密诱饵步骤', recordRefs: [pin(discussion)] },
      { id: id(42), order: 2, state: 'done', action: '首次', recordRefs: [pin(first)] },
      { id: id(43), order: 3, state: 'done', action: '私密诱饵混合步骤', decision: '私密诱饵决定',
        reason: '私密诱饵原因', recordRefs: [pin(first), pin(discussion)] },
      { id: id(44), order: 4, state: 'done', action: '复测', reason: '对照条件变更', recordRefs: [pin(second)] },
      { id: id(45), order: 5, state: 'planned', action: '无关步骤', recordRefs: [pin(other)] },
    ],
    graph: [
      { dependsOn: [], outputs: ['私密诱饵产出'] }, { dependsOn: [1], inputs: ['试样'] },
      { dependsOn: [1, 2], retryOf: 1, outputs: ['私密诱饵混合产出'] },
      { dependsOn: [2, 3], retryOf: 2, optional: true }, { dependsOn: [3], outputs: ['无关产出'] },
    ],
    method: {
      kind: 'plan', code: 'WF-11', groups: 1, experiments: [{ templateId: id(88), version: 2 }],
      snapshot: {
        scope: 'method', execution: 'planned', title: '通用方法', version: 3,
        steps: [{ action: '观察', inputs: [], outputs: [], fields: [], dependsOn: [], optional: false,
          experiment: { title: '通用实验', version: 2 } }],
      },
    },
  }
  const pins = [
    { ...pin(other), revisionId: other.revisionId, snapshot: other, positions: [[5, 1]] },
    { ...pin(second), revisionId: second.revisionId, snapshot: second, positions: [[4, 1]] },
    { ...pin(first), revisionId: first.revisionId, snapshot: first, positions: [[2, 1], [3, 1]] },
    { ...pin(discussion), revisionId: discussion.revisionId, snapshot: discussion, positions: [[1, 1], [3, 2]] },
  ]
  const files = [1, 2].map(n => ({
    localFileId: id(200 + n), name: '私密诱饵同名.raw', relativePath: n + '/私密诱饵同名.raw',
    bytes: 10 + n, sha256: String(n).repeat(64), mediaType: 'application/octet-stream',
  }))
  const manifest = new Map<string, CreateSource>([
    [id(101) + '/1', { kind: 'text', text: '私密诱饵原文' }],
    [id(102) + '/1', { kind: 'managed', files }],
    [id(102) + '/2', { kind: 'managed', files: [...files].reverse() }],
    [id(103) + '/2', { kind: 'external', locator: '合成私密诱饵目录', details: { device: '私密诱饵设备' } }],
    [id(104) + '/1', { kind: 'text', text: '前🧪摘录私密诱饵尾部' }],
    [id(105) + '/1', { kind: 'text', text: '无关原文' }],
  ])
  const calls: string[] = [], sourceCalls: string[] = []
  const db = { async query(sql: string, params: unknown[]) {
    calls.push(sql)
    if (sql.includes('FROM space_authors')) {
      expect(sql).toContain("current_user='eln_app'")
      expect(sql).toContain('current_space()=$3::uuid')
      expect(sql).toContain('account_id=$4')
      if (params[2] !== actor.spaceId || params[3] !== actor.id ||
          params[0] !== target.workflowId || params[1] !== target.version) return { rows: [] }
      return { rows: [{ asOf }] }
    }
    if (sql.includes('FROM workflow_versions')) {
      expect(sql).toContain('space_id=current_space()')
      expect(params).toEqual([target.workflowId, target.version])
      return { rows: [{ snapshot: flow, version: flow.version, committedAt: asOf }] }
    }
    if (sql.includes('FROM workflow_pins')) {
      expect(sql).toContain('space_id=current_space()')
      expect(sql).toContain('JOIN revisions')
      expect(sql).toContain("NOT is_trashed('record',r.record_id)")
      expect(params).toEqual([target.workflowId, target.version])
      return { rows: structuredClone(pins) }
    }
    const key = params.join('/')
    const item = manifest.get(key)
    if (sql.includes('FROM sources s JOIN source_versions')) {
      expect(sql).toContain("NOT is_trashed('source',s.id)")
      sourceCalls.push(key)
      const version = Number(params[1])
      return { rows: item ? [{ version, source: item, parent_version: version - 1 || null,
        created_at: new Date(created), note: '私密诱饵说明' }] : [] }
    }
    if (sql.includes('FROM source_files sf')) {
      return { rows: item?.kind === 'managed' ? item.files.map((file, position) => ({
        position, local_file_id: file.localFileId, bytes: file.bytes, sha256: file.sha256,
        name: file.name, relative_path: file.relativePath, media_type: file.mediaType, captured_at: null,
        id: id(300 + files.findIndex(slot => slot.localFileId === file.localFileId)), verified: file === files[0],
      })) : [] }
    }
    if (sql.includes('array_agg(other.id')) return { rows: [{ fileId: id(300), matches: [id(999)] }] }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  return { ctx: { db, actor }, flow, pins, first, second, manifest, calls, sourceCalls }
}

test('cuts before source reads and projection, remaps the graph and reconciles historical slots without bytes', async () => {
  const { ctx, flow, pins, sourceCalls } = fixture()
  const original = structuredClone({ flow, pins })
  const result = await readHandoffScope(ctx, { ...target, steps: [4, 3, 2, 1] })
  const { projection } = result
  expect({ flow, pins }).toEqual(original)
  expect(sourceCalls).toEqual([id(102) + '/1', id(103) + '/2', id(104) + '/1', id(102) + '/2'])
  expect(projection.process).toMatchObject({
    code: 'WF-12', version: 4, asOf, distinctRunCount: 1,
    records: [{ code: 'R-01', version: 1, body: '固定初稿' }, { code: 'R-02', version: 2, body: '固定修订' }],
  })
  expect(projection.process.steps).toEqual([
    { state: 'done', action: '首次', records: ['R-01'] },
    { state: 'done', action: '仅展示所选记录', records: ['R-01'] },
    { state: 'done', action: '复测', reason: '对照条件变更', records: ['R-02'] },
  ])
  expect(projection.graph).toEqual([
    { dependsOn: [], inputs: ['试样'] }, { dependsOn: [1] }, { dependsOn: [1, 2], retryOf: 1, optional: true },
  ])
  expect(projection.runs).toEqual([{ code: 'RUN-01', records: ['R-01', 'R-02'] }])
  expect(projection.sources).toEqual([
    { code: 'S-01', version: 1, kind: 'managed', files: [
      { name: '原件 1', status: 'unselected' }, { name: '原件 2', status: 'missing' },
    ] },
    { code: 'S-02', version: 2, kind: 'external' }, { code: 'S-03', version: 1, kind: 'text' },
    { code: 'S-01', version: 2, kind: 'managed', files: [
      { name: '原件 1', status: 'missing' }, { name: '原件 2', status: 'unselected' },
    ] },
  ])
  const bindings = result.bindings()
  expect(bindings).toMatchObject({
    ...target, asOf, stepOrders: [2, 3, 4],
    records: [
      { code: 'R-01', selectionCode: 'R-02', recordId: id(2), revisionId: id(12), version: 1, runId: id(32) },
      { code: 'R-02', selectionCode: 'R-03', recordId: id(2), revisionId: id(13), version: 2, runId: id(32) },
    ],
    runs: [{ code: 'RUN-01', runId: id(32) }],
  })
  expect(bindings.sources[3]).toMatchObject({ code: 'S-01', selectionCode: 'S-02', version: 2, sourceId: id(102),
    slots: [{ slot: 1, fileId: id(301), state: 'pending' },
      { slot: 2, fileId: id(300), state: 'verified', bytes: 11, sha256: '1'.repeat(64) }] })
  expect(JSON.stringify(bindings)).not.toMatch(/私密诱饵|无关/)
  expect(projection).not.toHaveProperty('measurements')
  expect(isHandoffInput(projection)).toBe(false)
  // This synthetic case has no measurements or analyses. Complete it only
  // in the test so both real renderers see the same scoped process.
  const input: HandoffInput = { ...projection, format: 'an-genesis-handoff-input', version: 1,
    measurements: [], analyses: [] }
  expect(isHandoffInput(input)).toBe(true)
  const printed = JSON.stringify([result, renderHandoff(input), renderHandoffDocuments(input)])
  expect(printed).toContain('摘录')
  expect(printed).not.toMatch(/私密诱饵|无关|全局待办|全局缺项|00000000-0000-|通用方法|前🧪|bindings|sha256/)
})

test('explicit full scope preserves authored fields and only the separately approved bound method version', async () => {
  const { ctx } = fixture()
  const { projection, bindings } = await readHandoffScope(ctx, { ...target, excludeRefs: [], methodVersion: 3 })
  expect(projection.process.question).toBe('如何复测？')
  expect(projection.process.gaps).toContain('全局缺项')
  expect(projection.process.todos).toContain('全局待办')
  expect(projection.process.records[0]).toMatchObject({ kind: 'discussion', code: 'R-01', body: '私密诱饵讨论' })
  expect(projection.method).toMatchObject({ scope: 'method', title: '通用方法', version: 3 })
  expect(JSON.stringify(projection)).not.toMatch(/00000000-0000-|私密诱饵同名|私密诱饵目录|私密诱饵设备|私密诱饵说明/)
  expect(bindings().sources.every(item => item.selectionCode === item.code)).toBe(true)
  const reduced = await readHandoffScope(ctx, { ...target, excludeRefs: ['R-01'] })
  expect(JSON.stringify(reduced)).not.toMatch(/私密诱饵|通用方法/)
  await expect(readHandoffScope(ctx, { ...target, methodVersion: 2 })).rejects.toMatchObject({ status: 404 })
})

test('excludes an append-only event across revisions and just the chosen source version, including all excerpts', async () => {
  const { ctx, sourceCalls } = fixture()
  const { projection } = await readHandoffScope(ctx, {
    ...target, steps: [2, 4], excludeEvents: [{ record: 'R-03', order: 1 }],
    excludeSources: [{ code: 'S-02', version: 1 }],
  })
  expect(sourceCalls).toEqual([id(103) + '/2', id(102) + '/2'])
  expect(projection.process.records.map(r => r.events.map(e => e.body))).toEqual([[], ['保留乙']])
  expect(JSON.stringify(projection)).not.toMatch(/回传甲|摘录|私密诱饵/)
  expect(projection.sources.map(s => [s.code, s.version])).toEqual([['S-01', 2], ['S-02', 2]])
})

test('a removed review citation hides even an action-only judgment on just its pinned revision', async () => {
  const { ctx, flow, first, pins } = fixture()
  first.sourceRefs.push({ ...source(104), locator: { kind: 'text', start: 2, end: 4 } })
  flow.steps[1]!.action = '撤销核准'
  flow.graph![1] = { dependsOn: [1] }
  const original = structuredClone({ flow, pins })
  const selection = { ...target, steps: [2, 4] }
  const { projection } = await readHandoffScope(ctx, {
    ...selection, excludeSources: [{ code: 'S-02', version: 1 }],
  })
  expect(projection.process.steps).toStrictEqual([
    { state: 'done', action: '仅展示所选记录', records: ['R-01'] },
    { state: 'done', action: '复测', reason: '对照条件变更', records: ['R-02'] },
  ])
  expect(projection.graph).toEqual([{ dependsOn: [] }, { dependsOn: [1], retryOf: 1, optional: true }])
  expect(projection.process.records[0]!.evidence).toMatchObject([
    { status: 'external', version: 2 }, { status: 'text', excerpt: '摘录' },
  ])
  expect(projection.process.records[1]!.evidence).toMatchObject([{ version: 2, location: '第 1 页' }])
  const input: HandoffInput = { ...projection, format: 'an-genesis-handoff-input', version: 1,
    measurements: [], analyses: [] }
  const printed = JSON.stringify([projection, renderHandoff(input), renderHandoffDocuments(input)])
  expect(printed).not.toContain('撤销核准')
  expect(printed).toContain('对照条件变更')
  expect({ flow, pins }).toEqual(original)
  const full = await readHandoffScope(ctx, selection)
  expect(full.projection.process.steps[0]!.action).toBe('撤销核准')
})

test('a plain link caption survives a partial cut but its decision, explanations and roles cannot be attributed', async () => {
  const { ctx, flow, first } = fixture()
  first.kind = 'note'
  first.execution = 'draft'
  delete first.runId
  first.events = []
  first.sourceRefs = [{ ...source(104), locator: { kind: 'text', start: 2, end: 4 } }, source(103, 2)]
  const step = flow.steps[1]!
  step.action = '核对外部引用'
  flow.graph![1] = { dependsOn: [1] }
  const selection = { ...target, steps: [2], excludeSources: [{ code: 'S-02', version: 1 }] }
  const plain = await readHandoffScope(ctx, selection)
  expect(plain.projection.process.steps).toStrictEqual([
    { state: 'done', action: '核对外部引用', records: ['R-01'] },
  ])
  const allCut = await readHandoffScope(ctx, { ...selection,
    excludeSources: [...selection.excludeSources, { code: 'S-03', version: 2 }],
  })
  expect(allCut.projection.process.steps[0]!.action).toBe('仅展示所选记录')
  // A whole-source reference has no locator. Dropping the last of these
  // must also remove a caption that names the originals.
  first.sourceRefs[0] = source(104)
  step.action = '核对原件 F1 和 F2'
  const noLocators = await readHandoffScope(ctx, { ...selection,
    excludeSources: [...selection.excludeSources, { code: 'S-03', version: 2 }],
  })
  expect(noLocators.projection.process.records[0]!.evidence).toEqual([])
  expect(noLocators.projection.process.steps[0]!.action).toBe('仅展示所选记录')
  expect(JSON.stringify(noLocators.projection)).not.toContain('核对原件 F1 和 F2')
  first.sourceRefs[0] = { ...source(104), locator: { kind: 'text', start: 2, end: 4 } }
  Object.assign(step, { action: '维持原值', decision: '已核准', reason: '日志佐证', next: '再次核实',
    input: '原始日志', output: '原判定', parameters: '日志条件' })
  flow.graph![1] = { dependsOn: [1], optional: true, inputs: ['原始日志'], outputs: ['核准决定'] }
  const { projection } = await readHandoffScope(ctx, selection)
  expect(projection.process.steps).toStrictEqual([
    { state: 'done', action: '仅展示所选记录', records: ['R-01'] },
  ])
  expect(projection.graph).toStrictEqual([{ dependsOn: [], optional: true }])
  expect(projection.process.records).toEqual(plain.projection.process.records)
  expect(projection.sources).toEqual([{ code: 'S-01', version: 2, kind: 'external' }])
  expect(JSON.stringify(projection)).not.toMatch(/维持原值|核准|日志|原判定|再次核实/)
})

test('no implicit head, space, identity or original selection can be supplied by the caller', async () => {
  const { ctx, calls } = fixture()
  for (const patch of [{ version: 0 }, { version: undefined }, { workflowId: 'WF-12' }, { body: 'override' },
    { spaceId: actor.spaceId }, { files: [id(300)] }, { steps: [1, 1] }, { excludeRefs: [id(1)] }]) {
    await expect(readHandoffScope(ctx, { ...target, ...patch } as HandoffSelection)).rejects.toMatchObject({ status: 400 })
  }
  expect(calls).toEqual([])
  for (const change of [{ spaceId: id(99) }, { id: id(99) }]) {
    await expect(readHandoffScope({ ...ctx, actor: { ...actor, ...change } }, target)).rejects.toMatchObject({ status: 404 })
  }
  await expect(readHandoffScope(ctx, { ...target, version: 3 })).rejects.toMatchObject({ status: 404 })
  expect(calls).toHaveLength(3)
})

test('invalid ordinals, unknown choices and exclusions leaving no step are rejected before resolving sources', async () => {
  const { ctx, sourceCalls } = fixture()
  for (const patch of [{ steps: [6] }, { steps: [1] }, { excludeRefs: ['R-02'] }, { excludeRefs: ['R-99'] },
    { excludeEvents: [{ record: 'R-03', order: 3 }] }, { excludeSources: [{ code: 'S-02', version: 3 }] }]) {
    await expect(readHandoffScope(ctx, { ...target, ...patch })).rejects.toMatchObject({ status: 400 })
  }
  expect(sourceCalls).toEqual([])
})

test('a hidden revision, shifted, duplicated, excess or mismatched pin fails closed even on a partial export', async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => f.pins.shift(),
    (f: ReturnType<typeof fixture>) => f.pins[2]!.positions.pop(),
    (f: ReturnType<typeof fixture>) => { f.pins[2]!.positions[1] = [3, 2] },
    (f: ReturnType<typeof fixture>) => f.pins.push(f.pins[0]!),
    (f: ReturnType<typeof fixture>) => { f.pins[2]!.revisionId = id(13) },
    (f: ReturnType<typeof fixture>) => { f.pins[2]!.snapshot = f.second },
  ]) {
    const f = fixture()
    mutate(f)
    await expect(readHandoffScope(f.ctx, { ...target, steps: [2] })).rejects.toMatchObject({ status: 404 })
    expect(f.sourceCalls).toEqual([])
  }
})

test('unavailable selected sources and post-cutoff revisions never fall back to current content', async () => {
  const f = fixture()
  f.manifest.delete(id(102) + '/1')
  await expect(readHandoffScope(f.ctx, target)).rejects.toMatchObject({ status: 404 })
  expect(f.sourceCalls).toEqual([id(102) + '/1'])
  const late = fixture()
  late.second.modifiedAt = '2026-03-04T00:00:00.123457Z'
  await expect(readHandoffScope(late.ctx, target)).rejects.toThrow('INVALID_PROCESS_INPUT')
})

test('a different revision of an excluded discussion cannot silently reintroduce the original events', async () => {
  const { ctx, pins, flow, sourceCalls } = fixture()
  const later = { ...pins[3]!.snapshot, revisionId: id(15), version: 2, body: '后续说明' }
  pins[3]!.positions = [[1, 1]]
  pins.push({ ...pin(later), revisionId: later.revisionId, snapshot: later, positions: [[3, 2]] })
  flow.steps[2]!.recordRefs[1] = pin(later)
  await expect(readHandoffScope(ctx, { ...target, excludeRefs: ['R-01'] })).rejects.toMatchObject({ status: 400 })
  expect(sourceCalls).toEqual([])
  const result = await readHandoffScope(ctx, target)
  expect(JSON.stringify(result)).not.toMatch(/私密诱饵|后续说明/)
  expect(sourceCalls).not.toContain(id(101) + '/1')
})

test('graphless workflows and steps without pins keep their authored order, with no implicit method or IDs', async () => {
  const { ctx, flow, sourceCalls } = fixture()
  delete flow.method
  delete flow.graph
  flow.steps.push({ id: id(46), order: 6, action: '后续检查', state: 'planned',
    next: '核对 ' + id(42), recordRefs: [] })
  const choice = { ...target, steps: [6] }
  const pending = readHandoffScope(ctx, choice)
  choice.steps[0] = 2
  const { projection, bindings } = await pending
  expect(projection.process.steps).toEqual([
    { action: '后续检查', state: 'planned', next: '（路径或标识已隐藏）', records: [] },
  ])
  expect(projection).not.toHaveProperty('graph')
  expect(projection).not.toHaveProperty('method')
  expect(projection.runs).toEqual([])
  expect(JSON.stringify(projection)).not.toContain('00000000-0000-')
  bindings().stepOrders[0] = 3
  expect(bindings().stepOrders).toEqual([6])
  expect(sourceCalls).toEqual([])
})

test('a historically valid plan binding must still pass the current public method boundary', async () => {
  const { ctx, flow, sourceCalls } = fixture()
  flow.method!.snapshot.title = '合成序列/1/fid'
  await expect(readHandoffScope(ctx, { ...target, methodVersion: 3 })).rejects.toMatchObject({ status: 404 })
  expect(sourceCalls).toEqual([])
  const { projection } = await readHandoffScope(ctx, target)
  expect(JSON.stringify(projection)).not.toContain('合成序列')
})
