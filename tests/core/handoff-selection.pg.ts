import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { HandoffInput } from '../../contracts/handoff-input.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../contracts/workflows.ts'
import {
  buildSelectedHandoff, previewHandoffSelection, readHandoffChoices,
  type HandoffBuildRequest, type HandoffPreviewRequest, type HandoffSeal,
} from '../../server/src/exports/handoff/selection.ts'
import { inspectHandoffZip } from '../inspect/handoff/index.ts'
import { business, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const lifetime = new AbortController()
const { signal } = lifetime
let pending = Promise.resolve()
function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      signal.throwIfAborted()
      return work()
    })
    return pending
  }
}

let f: Fixture
let flow: CreateWorkflow
let target: WorkflowReceipt
let stamp: { code: string, asOf: string }
let lostId: string
const keys: string[] = []
const occurred = { precision: 'day' as const, localDate: '2026-01-02' }
const body = '合成笔记', action = '复核原件'
const mediaType = 'application/octet-stream'
const lost = Buffer.from('LOST_SLOT'), chosen = Buffer.from('KEEP_SLOT'), skipped = Buffer.from('SKIP_SLOT')
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const forbidden = ['私密', 'private.raw', lost.toString(), skipped.toString(), digest(lost), digest(skipped)]
const stale = { status: 409, message: 'STALE_PREVIEW' }
const hidden = { status: 404, message: 'NOT_FOUND' }

async function write<T>(path: string, payload: object) {
  signal.throwIfAborted()
  const key = randomUUID()
  keys.push(key)
  const method = Buffer.isBuffer(payload) ? 'PUT' : path.startsWith('/records/') || path.startsWith('/workflows/')
    ? 'PATCH' : 'POST'
  const reply = await f.app.inject({
    method, url: '/api/v1' + path, payload, headers: {
      origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': key,
      ...(method === 'PUT' && { 'content-type': mediaType }),
    },
  })
  expect(reply.statusCode, path).toBe(method === 'POST' ? 201 : 200)
  return reply.json<T>()
}

beforeAll(phase(async () => {
  f = await sourceFixture()
  const data = [lost, chosen, skipped]
  const files = data.map((bytes, index) => ({
    localFileId: randomUUID(), name: 'private.raw', relativePath: 'SYNTHETIC/' + index + '/private.raw',
    bytes: bytes.length, sha256: digest(bytes), mediaType,
  }))
  const managed = await write<SourceReceipt>('/sources', { kind: 'managed', files })
  expect(managed.files.map(file => file.localFileId)).toEqual(files.map(file => file.localFileId))
  for (const [i, file] of managed.files.entries()) {
    const saved = await write<SourceReceipt>('/sources/' + managed.sourceId + '/files/' + file.fileId, data[i]!)
    expect(saved.files[i]).toMatchObject({ fileId: file.fileId, state: 'verified' })
  }
  lostId = managed.files[0]!.fileId
  const outside = await write<SourceReceipt>('/sources', { kind: 'external', locator: '私密位置/fid' })
  const discussion = await write<RecordReceipt>('/records', { kind: 'discussion', occurred, body: '私密讨论' })
  const note = await write<RecordReceipt>('/records', {
    kind: 'note', body, occurred,
    sourceRefs: [outside, managed].map(({ sourceId, version }) => ({ sourceId, version })),
  })
  const updated = await write<RecordReceipt>('/records/' + note.recordId, {
    baseVersion: note.version, changes: { event: { kind: 'return', body: '私密回传', occurred } },
  })
  const pin = ({ recordId, version }: RecordReceipt) => ({ recordId, version })
  flow = {
    question: '私密问题', todos: ['私密待办'], steps: [
      { id: randomUUID(), order: 1, state: 'done', action: '私密讨论步骤', recordRefs: [pin(discussion)] },
      { id: randomUUID(), order: 2, state: 'done', action, recordRefs: [pin(updated)] },
      { id: randomUUID(), order: 3, state: 'done', action: '私密第三步', recordRefs: [pin(updated)] },
    ],
  }
  target = await write<WorkflowReceipt>('/workflows', flow)
  expect([outside.version, managed.version, updated.version, target.version]).toEqual([1, 1, 2, 1])
  forbidden.push(f.alpha.spaceId, f.beta.spaceId, outside.sourceId, managed.sourceId, ...files.map(file => file.localFileId),
    ...managed.files.map(file => file.fileId), discussion.recordId, discussion.revisionId, note.recordId, note.revisionId,
    updated.revisionId, target.workflowId, ...flow.steps.map(step => step.id))
  stamp = await business(f, f.alpha, async ({ db }) => {
    const { rows } = await db.query<typeof stamp>(`SELECT code,
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
      FROM workflow_versions WHERE space_id=current_space() AND workflow_id=$1 AND version=1`, [target.workflowId])
    expect(rows).toHaveLength(1)
    return rows[0]!
  })
}))

afterAll(async () => {
  lifetime.abort()
  // A timeout can leave an authorized request or the slot restoration in flight.
  await Promise.allSettled([pending])
  if (!f) return
  try {
    for (const table of ['workflow_pins', 'workflow_versions', 'events']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
    await clearSynthetic(f, keys)
  } finally { await f.close() }
})

function choices(user = f.alpha) {
  return business(f, user, ctx => readHandoffChoices(ctx, target, signal))
}
function preview(request: HandoffPreviewRequest, user = f.alpha) {
  return business(f, user, ctx => previewHandoffSelection(ctx, request, signal))
}
function build(command: HandoffBuildRequest, seal: HandoffSeal, user = f.alpha) {
  return business(f, user, ctx => buildSelectedHandoff(ctx, command, seal, signal))
}

// Record codes can vary with UUID order. Select from the owner's full menu.
// Retain step 2, drop the discussion by default and explicitly cut step 3.
function pick(menu: Awaited<ReturnType<typeof choices>>) {
  const record = menu.steps[1]!.records[0]!
  const outside = menu.sources.find(s => s.kind === 'external')!
  const managed = menu.sources.find(s => s.kind === 'managed')!
  return {
    selection: {
      ...target, steps: [1, 2], excludeEvents: [{ record, order: 1 }],
      excludeSources: [{ code: outside.code, version: outside.version }],
    },
    selected: [{ selectionCode: managed.code, version: managed.version, slot: 2 }],
  }
}

test('D03 owner menu, cropped preview and build enforce the same account and explicit selection intent', phase(async () => {
  const menu = await choices()
  expect(menu.workflow).toEqual({ ...stamp, version: 1 })
  expect(menu.discussions).toEqual(menu.steps[0]!.records)
  expect(menu.discussions).toHaveLength(1)
  expect(menu.steps[2]!.records).toEqual(menu.steps[1]!.records)
  expect(menu.sources).toEqual([
    { code: 'S-01', version: 1, kind: 'external', files: 0 },
    { code: 'S-02', version: 1, kind: 'managed', files: 3 },
  ])
  expect(menu.records.find(r => r.code === menu.steps[1]!.records[0])).toMatchObject({
    kind: 'note', version: 2, events: [{ order: 1, kind: 'return', sources: [] }],
    sources: [{ code: 'S-01', version: 1 }, { code: 'S-02', version: 1 }],
  })
  const full = await preview({ selection: { ...target, excludeRefs: [] } })
  expect(full).toMatchObject({ counts: { steps: 3, records: 2, discussions: 1, events: 1, sources: 2 },
    external: 1, preview: { totals: { included: 0, unselected: 3 } } })
  const request = pick(menu)
  const result = await preview(request)
  expect(result.counts).toEqual({ steps: 1, records: 1, discussions: 0, events: 0, distinctRuns: 0,
    measurements: 0, analysisVersions: 0, sources: 1 })
  expect(result.preview).toMatchObject({ workflow: menu.workflow, stepOrders: [2],
    totals: { included: 1, unselected: 2, missing: 0, external: 0 } })
  expect(result.preview.items[1]).toMatchObject({ selectionCode: 'S-02', code: 'S-01', slot: 2, status: 'included' })
  const seal = result.seal()
  const wire = JSON.stringify([menu, full, result])
  for (const value of [...forbidden, body, action, digest(chosen), seal.attachmentToken]) expect(wire).not.toContain(value)

  const command: HandoffBuildRequest = { ...request, preview: result.preview.token, confirmed: true, allowMissing: false }
  await expect(choices(f.beta)).rejects.toMatchObject(hidden)
  await expect(preview(request, f.beta)).rejects.toMatchObject(hidden)
  await expect(build(command, seal, f.beta)).rejects.toMatchObject(hidden)
  // Same visible content, different decision about sharing discussions.
  const explicit = { ...request.selection, excludeRefs: menu.discussions }
  await expect(build({ ...command, selection: explicit }, seal)).rejects.toMatchObject(stale)
  const [item] = request.selected
  await expect(build({ ...command, selected: [{ ...item!, selectionCode: 'S-01' }] }, seal)).rejects.toMatchObject(stale)
  await expect(build(command, full.seal())).rejects.toMatchObject(stale)
  const expected = { ...expectedPackage('unselected'), snapshotId: result.snapshotId, generatedAt: result.generatedAt }
  const archive = await build(command, seal)
  expect(inspectHandoffZip(archive.zip, expected)).toMatchObject({
    ok: true, fullyVerified: true, issues: [], unpinned: [], external: [], missing: [],
    unselected: [1, 3].map(slot => ({ code: 'S-01', version: 1, slot })),
  })
}))

// Both five-page expectations come from the fixture writes, workflow commit
// and deliberate slot loss. Never derive text or facts from a preview,
// production renderer, manifest or output member.
function expectedPackage(first: 'unselected' | 'missing') {
  const { code, asOf } = stamp
  const heading = '工作流选段 ' + code
  const cutoff = code + ' 第 1 版 · 数据截至 ' + asOf
  const gap = '仅列所选范围内的步骤和依据，未列全部依赖与全局说明。'
  const sha256 = digest(chosen)
  const input: HandoffInput = {
    format: 'an-genesis-handoff-input', version: 1, runs: [], measurements: [], analyses: [],
    process: {
      scope: 'workflow', code, asOf, version: 1, title: heading, question: '选段未附完整研究问题',
      distinctRunCount: 0, gaps: [gap], todos: [],
      steps: [{ action, state: 'done', records: ['R-01'] }],
      records: [{ code: 'R-01', kind: 'note', version: 2, body, occurred, execution: 'draft', sections: {},
        events: [], evidence: [{ code: 'S-01', version: 1, status: 'unselected' }] }],
    },
    sources: [{ code: 'S-01', kind: 'managed', version: 1, files: [
      { name: '原件 1', status: first },
      { name: '原件 2', status: 'included', path: 'files/000001.bin', bytes: chosen.length, sha256 },
      { name: '原件 3', status: 'unselected' },
    ] }],
  }
  const documents = {
    'README.md': [
      '# 交接说明 · ' + heading, '', cutoff, '', '研究问题　选段未附完整研究问题', '',
      '本次范围包括 1 条记录、0 次独立运行和 0 次回传。重复引用、回传和重新分析不增加运行次数。', '',
      first === 'missing' ? '已附 1 件，缺失 1 件，未选 1 件。无外部位置引用。'
        : '已附 1 件，缺失 0 件，未选 2 件。无外部位置引用。', '',
      '## 离线阅读', '', '用 UTF-8 文本阅读器打开以下文件，无需登录。', '',
      '- run.md 按步骤列出判断、原因与原记录，末尾有 1 项缺口和 0 项待办。',
      '- sources.md 按来源编号、版本和文件槽定位原件，列出获准的摘录与引用位置。',
      '- template.md 注明本次未提供方法模板。',
      '- runs.csv 只按“运行”行计次。其余行列出记录、步骤、回传、测量和采用的分析，每条读数单列。' +
        '缺测或无法无损表示的数值留空，请核对状态、原始表达和单位。',
      '- workflow.json 保留关联与分析版本。manifest.json 列出生成时间、成员路径、字节数和 SHA-256。', '',
      '请保留目录层级，用清单核对附件。原件可能含私人信息，转交前请另行检查。', '',
    ].join('\n'),
    'run.md': [
      '# ' + heading, '', cutoff, '', '研究问题　选段未附完整研究问题', '',
      '## 独立运行 · 0 次', '', '本次范围内没有独立运行。', '',
      '## 步骤与判断', '', '### 步骤 1 · 复核原件', '', '- 已完成 · 关联记录 R-01', '',
      '## 记录与后续事件', '', '### R-01 第 2 版 · 笔记', '', '2026-01-02 · 草稿', '', '合成笔记', '',
      '依据　S-01 第 1 版（详见 sources.md）', '', '## 缺口与未决事项', '', '- ' + gap, '',
      '## 待办', '', '暂无登记。', '',
    ].join('\n'),
    'sources.md': [
      '# 来源与原件', '', cutoff, '', '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。', '',
      '## S-01 第 1 版', '',
      first === 'missing' ? '- 槽 1 · 原件 1 · 缺失，未附原件，待补取' : '- 槽 1 · 原件 1 · 未选择，未附原件',
      '- 槽 2 · 原件 2 · 已附 · files/000001.bin · 9 字节 · SHA-256 ' + sha256,
      '- 槽 3 · 原件 3 · 未选择，未附原件', '', '引用位置', '', '- 记录 R-01 第 2 版', '',
    ].join('\n'),
    'template.md': '# 方法模板\n\n本次未提供方法模板。\n',
    'runs.csv': [
      '"行类型","工作流","工作流版本","数据截止 UTC","运行编号","记录编号","记录版本","发生日期与时间","步骤",' +
        '"名称或行动","步骤条件（原文含单位）","判断","原因","原文或产出","测量编号","采用分析编号","采用分析版本",' +
        '"读数名称","读数时点","状态","读数数值","读数单位","原始表达","来源与版本"',
      ['"记录"', '"' + code + '"', 1, '"' + asOf + '"', '', '"R-01"', 2, '"2026-01-02"', '', '"笔记"',
        '', '', '', '"合成笔记"', '', '', '', '', '', '"草稿"', '', '', '', '"S-01 第 1 版"'].join(','),
      ['"步骤"', '"' + code + '"', 1, '"' + asOf + '"', '', '"R-01"', '', '', 1, '"复核原件"',
        '', '', '', '', '', '', '', '', '', '"已完成"', '', '', '', ''].join(','),
    ].join('\r\n'),
  }
  return { input, documents, forbidden }
}

test('D03 missing consent binds only the rechecked slots and the reviewed workflow revision through G33', phase(async () => {
  const request = pick(await choices())
  const initial = await preview(request)
  const confirm = (preview: string): HandoffBuildRequest => ({ ...request, preview, confirmed: true, allowMissing: true })
  expect(initial.missing).toBe(0)
  expect(lostId).toMatch(/^[0-9a-f-]{36}$/)
  const path = join(f.root, f.alpha.spaceId, lostId)
  const stat = await lstat(path)
  expect(stat.isFile() && stat.nlink === 1 && await realpath(path) === path).toBe(true)
  expect(await readFile(path)).toEqual(lost)
  signal.throwIfAborted()
  await unlink(path)
  try {
    // Even broad consent on an earlier preview cannot cover a new loss.
    await expect(build(confirm(initial.preview.token), initial.seal())).rejects.toMatchObject(stale)
    const reviewed = await preview(request)
    expect(reviewed.missing).toBe(1)
    expect(reviewed.preview.items).toEqual(['missing', 'included', 'unselected'].map((status, i) => ({
      code: 'S-01', selectionCode: 'S-02', version: 1, slot: i + 1, name: '原件 ' + (i + 1), bytes: 9, status,
    })))
    const command = confirm(reviewed.preview.token), seal = reviewed.seal()
    const missing = [{ code: 'S-01', version: 1, slot: 1 }]
    await expect(build({ ...command, allowMissing: false }, seal)).rejects.toMatchObject({
      status: 409, message: 'ATTACHMENT_MISSING', details: { missing },
    })

    // Move the head after review. Both versions exist, but only v1 was approved.
    const next = await write<WorkflowReceipt>('/workflows/' + target.workflowId, {
      baseVersion: 1, changes: { ...flow, steps: flow.steps.map(step =>
        step.order === 2 ? { ...step, action: '私密新版步骤' } : step) },
    })
    expect(next).toEqual({ ...target, version: 2 })
    const selection = { ...request.selection, ...next }
    expect((await preview({ ...request, selection })).preview.workflow).toMatchObject({ code: stamp.code, version: 2 })
    await expect(build({ ...command, selection }, seal)).rejects.toMatchObject(stale)

    const { snapshotId, generatedAt } = reviewed
    const expected = { ...expectedPackage('missing'), snapshotId, generatedAt }
    const archive = await build(command, seal)
    expect(archive).toMatchObject({ snapshotId, generatedAt, bytes: archive.zip.length, sha256: digest(archive.zip) })
    expect(inspectHandoffZip(archive.zip, expected)).toMatchObject({
      ok: true, fullyVerified: true, issues: [], unpinned: [], external: [], missing,
      unselected: [{ code: 'S-01', version: 1, slot: 3 }],
    })
    const pages = expected.documents
    const wrong = inspectHandoffZip(archive.zip, {
      ...expected, documents: { ...pages, 'run.md': pages['run.md'].replace(action, '私密新版步骤') },
    })
    expect(wrong.fullyVerified).toBe(false)
    expect(wrong.issues).toContainEqual({ code: 'DOCUMENT', at: 'run.md' })
  } finally {
    await writeFile(path, lost, { flag: 'wx', mode: 0o600 })
  }
}))
