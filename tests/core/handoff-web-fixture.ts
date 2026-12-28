import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { chromium, type Browser, type Page, type Response } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { session, type SourceReceipt } from '../../contracts/core.ts'
import type { HandoffInput } from '../../contracts/handoff-input.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { WorkflowReceipt } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { business, type Fixture } from './batch-fixture.ts'
import { fillPrivate } from './private-field.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

export type Scenario = Awaited<ReturnType<typeof seed>> & {
  checkOtherAccount(snapshotId: string, target?: WorkflowReceipt): Promise<void>
}
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

// Only the inputs are seeded. The signed-in page owns every handoff export.
async function seed(f: Fixture, keys: string[]) {
  const mediaType = 'application/octet-stream'
  async function write<T>(path: string, payload: object) {
    const operation = randomUUID(), upload = Buffer.isBuffer(payload)
    keys.push(operation)
    const response = await f.app.inject({
      method: upload ? 'PUT' : 'POST', url: '/api/v1/' + path, payload,
      headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf,
        'idempotency-key': operation, ...(upload && { 'content-type': mediaType }) },
    })
    assert.equal(response.statusCode, upload ? 200 : 201, path)
    return response.json<T>()
  }
  const lost = Buffer.from('DROP_SLOT'), chosen = Buffer.from('KEEP_SLOT'), skipped = Buffer.from('SKIP_SLOT')
  const bytes = [lost, chosen, skipped]
  const files = bytes.map((data, i) => ({
    name: 'private.raw', relativePath: 'SYNTHETIC/' + i + '/private.raw', localFileId: randomUUID(),
    bytes: data.length, sha256: digest(data), mediaType,
  }))
  const managed = await write<SourceReceipt>('sources', { kind: 'managed', files })
  assert.deepEqual(managed.files.map(file => file.localFileId), files.map(file => file.localFileId))
  for (const [i, file] of managed.files.entries()) {
    const saved = await write<SourceReceipt>('sources/' + managed.sourceId + '/files/' + file.fileId, bytes[i]!)
    assert.equal(saved.files[i]!.state, 'verified')
  }
  const privateText = await write<SourceReceipt>('sources', { kind: 'text', text: '私密摘录' })
  const f1 = await write<SourceReceipt>('sources', { kind: 'external', locator: '私密位置甲/F1' })
  const f2 = await write<SourceReceipt>('sources', { kind: 'external', locator: '私密位置乙/F2' })
  const ref = ({ sourceId, version }: SourceReceipt) => ({ sourceId, version })
  const occurred = { precision: 'day' as const, localDate: '2026-01-02' }
  const discussion = await write<RecordReceipt>('records', { kind: 'discussion', body: '私密讨论', occurred })
  const body = '合成交接笔记', action = '核对两个外部引用'
  const note = await write<RecordReceipt>('records', {
    kind: 'note', body, occurred, sourceRefs: [
      { ...ref(privateText), locator: { kind: 'text', start: 0, end: 4 } }, ref(f1), ref(f2), ref(managed),
    ],
  })
  const pin = ({ recordId, version }: RecordReceipt) => ({ recordId, version })
  const title = '私密合成工作流'
  const steps = [
    { id: randomUUID(), order: 1, state: 'done', action: '私密讨论步骤', recordRefs: [pin(discussion)] },
    { id: randomUUID(), order: 2, state: 'done', action, recordRefs: [pin(note)] },
  ]
  const target = await write<WorkflowReceipt>('workflows', { title, question: '私密问题', steps })
  assert.equal(target.version, 1)
  const stamp = await business(f, f.alpha, async ({ db }) => {
    const { rows } = await db.query<{ code: string, asOf: string }>(`SELECT code,
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
      FROM workflow_versions WHERE space_id=current_space() AND workflow_id=$1 AND version=1`, [target.workflowId])
    assert.equal(rows.length, 1)
    return { ...rows[0]!, version: 1 }
  })
  const forbidden = ['私密', 'private.raw', 'SYNTHETIC/', lost.toString(), skipped.toString(), digest(lost), digest(skipped),
    f.alpha.spaceId, target.workflowId, discussion.recordId, discussion.revisionId, note.recordId, note.revisionId,
    ...[privateText, f1, f2, managed].map(s => s.sourceId), ...managed.files.map(file => file.fileId),
    ...files.map(file => file.localFileId), ...steps.map(step => step.id)]
  async function withMissing<T>(check: () => Promise<T>) {
    const id = managed.files[0]!.fileId
    assert.match(id, /^[a-f0-9-]{36}$/)
    const path = join(f.root, f.alpha.spaceId, id)
    const stat = await lstat(path)
    assert(stat.isFile() && stat.nlink === 1 && await realpath(path) === path)
    assert((await readFile(path)).equals(lost))
    await unlink(path)
    try { return await check() } finally { await writeFile(path, lost, { flag: 'wx', mode: 0o600 }) }
  }
  return { target, title, stamp, body, action, occurred, chosen, hashes: bytes.map(digest), forbidden, withMissing,
    retainedStep: steps[0]!, retired: pin(note), managedRef: ref(managed) }
}

// Both five-page expectations come from the fixture writes, workflow commit
// and deliberate slot loss. Never derive text or facts from a preview,
// production renderer, manifest or output member.
export function expectedPackage({ stamp, chosen, body, action, occurred, forbidden }: Scenario, first: 'unselected' | 'missing') {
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
      records: [{ code: 'R-01', kind: 'note', version: 1, body, occurred, execution: 'draft', sections: {},
        events: [], evidence: [
          { code: 'S-01', version: 1, status: 'external' }, { code: 'S-02', version: 1, status: 'external' },
          { code: 'S-03', version: 1, status: 'unselected' },
        ] }],
    },
    sources: [
      { code: 'S-01', kind: 'external', version: 1 }, { code: 'S-02', kind: 'external', version: 1 },
      { code: 'S-03', kind: 'managed', version: 1, files: [
        { name: '原件 1', status: first },
        { name: '原件 2', status: 'included', path: 'files/000001.bin', bytes: chosen.length, sha256 },
        { name: '原件 3', status: 'unselected' },
      ] },
    ],
  }
  const documents = {
    'README.md': [
      '# 交接说明 · ' + heading, '', cutoff, '', '研究问题　选段未附完整研究问题', '',
      '本次范围包括 1 条记录、0 次独立运行和 0 次回传。重复引用、回传和重新分析不增加运行次数。', '',
      first === 'missing' ? '已附 1 件，缺失 1 件，未选 1 件。另有 2 处仅引用外部位置，需回原设备核对。'
        : '已附 1 件，缺失 0 件，未选 2 件。另有 2 处仅引用外部位置，需回原设备核对。', '',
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
      '## 步骤与判断', '', '### 步骤 1 · 核对两个外部引用', '', '- 已完成 · 关联记录 R-01', '',
      '## 记录与后续事件', '', '### R-01 第 1 版 · 笔记', '', '2026-01-02 · 草稿', '', '合成交接笔记', '',
      '依据　S-01 第 1 版、S-02 第 1 版、S-03 第 1 版（详见 sources.md）', '', '## 缺口与未决事项', '', '- ' + gap, '',
      '## 待办', '', '暂无登记。', '',
    ].join('\n'),
    'sources.md': [
      '# 来源与原件', '', cutoff, '', '同名文件请按来源版本和槽号区分。附带情况以本次逐件清单为准。', '',
      '## S-01 第 1 版', '', '仅引用外部位置，未附原件。请回原设备核对。', '',
      '引用位置', '', '- 记录 R-01 第 1 版', '',
      '## S-02 第 1 版', '', '仅引用外部位置，未附原件。请回原设备核对。', '',
      '引用位置', '', '- 记录 R-01 第 1 版', '',
      '## S-03 第 1 版', '',
      first === 'missing' ? '- 槽 1 · 原件 1 · 缺失，未附原件，待补取' : '- 槽 1 · 原件 1 · 未选择，未附原件',
      '- 槽 2 · 原件 2 · 已附 · files/000001.bin · 9 字节 · SHA-256 ' + sha256,
      '- 槽 3 · 原件 3 · 未选择，未附原件', '', '引用位置', '', '- 记录 R-01 第 1 版', '',
    ].join('\n'),
    'template.md': '# 方法模板\n\n本次未提供方法模板。\n',
    'runs.csv': [
      '"行类型","工作流","工作流版本","数据截止 UTC","运行编号","记录编号","记录版本","发生日期与时间","步骤",' +
        '"名称或行动","步骤条件（原文含单位）","判断","原因","原文或产出","测量编号","采用分析编号","采用分析版本",' +
        '"读数名称","读数时点","状态","读数数值","读数单位","原始表达","来源与版本"',
      ['"记录"', '"' + code + '"', 1, '"' + asOf + '"', '', '"R-01"', 1, '"2026-01-02"', '', '"笔记"',
        '', '', '', '"合成交接笔记"', '', '', '', '', '', '"草稿"', '', '', '', '"S-01 第 1 版、S-02 第 1 版、S-03 第 1 版"'].join(','),
      ['"步骤"', '"' + code + '"', 1, '"' + asOf + '"', '', '"R-01"', '', '', 1, '"核对两个外部引用"',
        '', '', '', '', '', '', '', '', '', '"已完成"', '', '', '', ''].join(','),
    ].join('\r\n'),
  }
  return { input, documents, forbidden }
}

// Use the second member's existing session on the same mounted API as Edge.
// Keep its credentials and the error bodies inside the fixture.
async function verifyDenials(api: ReturnType<typeof secureApi>, origin: string, beta: Fixture['beta'],
  target: WorkflowReceipt, snapshotId: string) {
  const headers = { origin, cookie: beta.cookie, 'x-csrf-token': beta.csrf }
  async function member() {
    const reply = await api.inject({ method: 'GET', url: '/api/v1/session', headers })
    assert.equal(reply.statusCode, 200)
    const account: unknown = reply.json()
    assert(Check(session, account) && account.spaceId === beta.spaceId && !account.aiEnabled)
    return account.userId
  }
  let stage = 'initial session'
  try {
    const user = await member()
    for (const download of [true, false]) {
      stage = download ? 'missing ZIP' : 'workflow history'
      const reply = await api.inject(download
        ? { method: 'GET', url: '/api/v1/handoffs/' + snapshotId + '/download', headers }
        : { method: 'POST', url: '/api/v1/handoffs/history', headers, payload: target })
      assert.equal(reply.statusCode, 404)
      assert.equal(reply.headers['cache-control'], 'no-store')
      assert.equal(String(reply.headers['content-type']).split(';')[0], 'application/json')
      assert(!reply.rawPayload.includes(Buffer.from('PK\x03\x04')))
      for (const name of ['content-disposition', 'content-range', 'location', 'x-handoff-operation']) {
        assert.equal(reply.headers[name], undefined)
      }
      const problem = reply.json()
      const requestId = problem.error.requestId
      assert(typeof requestId === 'string' && requestId.length > 0)
      assert(!reply.body.includes(snapshotId) && !reply.body.includes(target.workflowId))
      assert.deepEqual(problem, { error: {
        code: 'NOT_FOUND', retryable: false, requestId, message: '请求未完成，请检查输入和权限',
      } })
    }
    stage = 'final session'
    assert.equal(await member(), user)
  } catch {
    throw new Error('AC30 second-account check failed at ' + stage)
  }
}

async function cleanup(f: Fixture, keys: string[]) {
  // Limit teardown to handoff and report tables in this test schema and the
  // newly created synthetic space. Remove dependent rows before K5 pins.
  for (const table of ['handoff_exports', 'markdown_previews', 'trash_entries', 'workflow_pins', 'workflow_versions',
    'report_pins', 'report_revisions', 'report_baselines', 'events', 'runs']) {
    await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
  }
  await clearSynthetic(f, keys)
}

// A replay may return only the exact rejected build or history response it
// validated. Even a second failure on the same route fails the run.
type Peer = Pick<Fixture, 'app' | 'alpha' | 'origin' | 'owner'>
type Replay = (page: Page, data: Scenario, peer: Peer, track: (key: string) => void) => Promise<Response | void>

async function run(check: Replay) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  const { port } = address
  const origin = 'https://localhost:' + port
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const api = secureApi({ pool, limits, storage, origin }, tls)
  const keys: string[] = []
  let browser: Browser | undefined
  try {
    const seedData = await seed(fixture, keys)
    const data: Scenario = {
      ...seedData,
      checkOtherAccount(snapshotId, target = seedData.target) {
        assert(fixture.beta.spaceId !== alpha.spaceId, 'Expected two isolated synthetic accounts')
        return verifyDenials(api, origin, fixture.beta, target, snapshotId)
      },
    }
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true })
    context.setDefaultTimeout(10000)
    const page = await context.newPage()
    const errors: string[] = []
    const rejected: Response[] = []
    page.on('pageerror', error => errors.push(error.name))
    page.on('response', reply => {
      const path = new URL(reply.url()).pathname
      if (reply.status() < 400 || (path === '/api/v1/session' && reply.status() === 401)) return
      if (reply.request().method() === 'POST' && (
        (reply.status() === 409 && reply.url() === origin + '/api/v1/handoffs') ||
        (reply.status() === 404 && reply.url() === origin + '/api/v1/handoffs/history'))) {
        rejected.push(reply)
        return
      }
      errors.push(reply.status() + ' ' + path.replace(/[0-9a-f-]{36}/g, ':id'))
    })
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() !== 'POST') return
      if (/^\/api\/v1\/(ai\/(previews|jobs)|jobs\/[^/]+\/retry)$/.test(path)) errors.push('unexpected model dispatch')
      const key = request.headers()['idempotency-key']
      if ((path === '/api/v1/handoffs' || path === '/api/v1/exports/preview') &&
          key && /^[0-9a-f-]{36}$/.test(key)) keys.push(key)
    })
    await page.goto(origin)
    await fillPrivate(page.getByLabel('账号', { exact: true }), admin.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), admin.password)
    const [reply] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/v1/sessions' && r.request().method() === 'POST'),
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ])
    assert.equal(reply.status(), 200)
    const login = await reply.json()
    assert(login.spaceId === alpha.spaceId, 'Unexpected synthetic browser account')
    assert.equal(login.aiEnabled, false)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    const { app, owner } = fixture
    const expected = await check(page, data, { app, owner, alpha, origin: fixture.origin }, key => keys.push(key))
    assert.equal(rejected.length, expected ? 1 : 0)
    if (expected) assert(rejected[0] === expected, 'Unexpected handoff rejection')
    assert.equal((await owner.query('SELECT 1 FROM markdown_exports WHERE space_id=$1', [alpha.spaceId])).rowCount, 0)
    assert.deepEqual(errors, [])
  } finally {
    try { await browser?.close() } finally {
      try {
        await api.close()
        await cleanup(fixture, keys)
      } finally { await fixture.close() }
    }
  }
}

export async function withHandoffDesk(check: Replay) {
  const db = cluster('test', true)
  if (!db.control('start')) throw new Error('Test cluster already in use')
  try {
    await bootstrap(db)
    await run(check)
  } finally { db.control('stop') }
}
