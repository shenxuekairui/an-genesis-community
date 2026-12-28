import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { join } from 'node:path'
import { localTls } from '../../infra/local/tls.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Session, SourceReceipt } from '../../contracts/core.ts'
import {
  markdownPreview, markdownResult, type MarkdownPreview, type MarkdownResult, type MarkdownSelection,
} from '../../contracts/markdown-export.ts'
import type { CreateRecord, RecordReceipt } from '../../contracts/records.ts'
import type { WorkflowReceipt } from '../../contracts/workflows.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Pick<Fixture['alpha'], 'cookie' | 'csrf'>
type Options = { actor?: Browser | null, key?: string, payload?: object }
let fixture: Fixture
let second: Browser

async function loginAgain(): Promise<Browser> {
  const login = await fixture.app.inject({
    method: 'POST', url: '/api/v1/sessions', headers: { origin: fixture.origin }, payload: fixture.admin,
  })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  return { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']) }
}

beforeAll(async () => {
  fixture = await sourceFixture()
  second = await loginAgain()
  expect(second.cookie !== fixture.alpha.cookie).toBe(true)
})
afterAll(async () => { await fixture?.close() })

async function send(method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, status: number, options: Options = {}) {
  const { actor = fixture.alpha, payload, key = randomUUID() } = options
  const response = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: {
      origin: fixture.origin,
      ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}),
      ...(actor ? { cookie: actor.cookie, 'x-csrf-token': actor.csrf } : {}),
      ...(method !== 'GET' && key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(response.statusCode, method + ' ' + path).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    expect(response.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
    expect(response.headers['content-disposition']).toBeUndefined()
  }
  return response
}

async function record(payload: CreateRecord) {
  const { recordId, version } = (await send('POST', '/records', 201, { payload })).json<RecordReceipt>()
  return { recordId, version }
}

function selection(kind: MarkdownSelection['kind'], id: string, version = 1): MarkdownSelection {
  return { kind, targets: [id], versions: [version], formats: ['markdown'], includeFileIds: [], excludeRefs: [], redactions: [] }
}

async function preview(payload: MarkdownSelection, options: Options = {}) {
  const view = (await send('POST', '/exports/preview', 201, { ...options, payload })).json<MarkdownPreview>()
  expect(Check(markdownPreview, view)).toBe(true)
  const bytes = Buffer.from(view.markdown, 'utf8')
  expect(view.bytes).toBe(bytes.length)
  expect(view.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
  return view
}

async function confirm(view: MarkdownPreview, options: Options = {}) {
  const payload = { previewId: view.previewId, allowMissing: false }
  const job = (await send('POST', '/exports', 201, { ...options, payload })).json<MarkdownResult>()
  expect(Check(markdownResult, job)).toBe(true)
  expect(job).toMatchObject({ bytes: view.bytes, sha256: view.sha256, state: 'succeeded' })
  return job
}

const download = (id: string) => '/exports/' + id + '/download'

async function verifyDownload(job: MarkdownResult, view: MarkdownPreview, actor: Browser = fixture.alpha) {
  const reply = await send('GET', download(job.resultId), 200, { actor })
  expect(reply.headers['content-type']).toMatch(/^text\/markdown(?:;|$)/i)
  expect(reply.headers['content-disposition']).toMatch(/^attachment(?:;|$)/i)
  expect(reply.headers['x-content-type-options']).toBe('nosniff')
  expect(reply.rawPayload).toEqual(Buffer.from(view.markdown, 'utf8'))
  expect(reply.rawPayload.length).toBe(job.bytes)
  expect(createHash('sha256').update(reply.rawPayload).digest('hex')).toBe(job.sha256)
}

test('AI off, two runs and one discussion stay pinned across reordering, reuse and edits before confirmation', async () => {
  expect((await send('GET', '/session', 200)).json<Session>().aiEnabled).toBe(false)
  const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true } as const
  const first = await record({ ...experiment, body: '第一次合成读数 🧪' })
  const next = await record({ ...experiment, body: '第二次合成读数' })
  const discussion = await record({ kind: 'discussion', body: '讨论合成偏差' })
  const steps = [
    { id: randomUUID(), order: 1, action: '比较读数', state: 'done', recordRefs: [first, next] },
    { id: randomUUID(), order: 2, action: '复核差异', state: 'planned', recordRefs: [next, discussion], next: '补做对照' },
  ]
  const payload = { question: '为何读数不一致？', steps, gaps: ['缺少对照'] }
  const create = async (title: string) =>
    (await send('POST', '/workflows', 201, { payload: { ...payload, title } })).json<WorkflowReceipt>()
  const original = await create('首次核对')
  const other = await create('另一工作流')
  const target = selection('workflow', original.workflowId)
  const before = await preview(target)
  const reused = await preview(selection('workflow', other.workflowId))
  for (const view of [before, reused]) {
    expect(view.counts).toEqual({ records: 3, steps: 2, distinctRuns: 2 })
    expect(view.privateWarnings.some(text => text.includes('讨论'))).toBe(true)
    for (const text of ['第一次合成读数 🧪', '第二次合成读数', '讨论合成偏差', '步骤 1：比较读数', '补做对照', '缺少对照']) {
      expect(view.markdown).toContain(text)
    }
    expect(view.markdown.match(/第二次合成读数/g)).toHaveLength(1)
    for (const id of [first.recordId, next.recordId, discussion.recordId, original.workflowId]) {
      expect(view.markdown).not.toContain(id)
    }
  }
  expect(reused.markdown).not.toContain('首次核对')
  expect(reused.snapshotId).not.toBe(before.snapshotId)
  const reordered = [...steps].reverse().map((step, i) => ({ ...step, order: i + 1 }))
  await send('PATCH', '/workflows/' + original.workflowId, 200, {
    actor: second, payload: { baseVersion: 1, changes: { ...payload, steps: reordered } },
  })
  await send('PATCH', '/records/' + first.recordId, 200, {
    actor: second, payload: { baseVersion: 1, changes: { body: '预览后修改的正文' } },
  })
  const after = await preview(selection('workflow', original.workflowId, 2))
  expect(after.counts).toEqual(before.counts)
  expect(after.markdown).toContain('步骤 1：复核差异')
  expect(after.markdown).not.toContain('预览后修改的正文')
  const job = await confirm(before)
  const later = await confirm(after)
  expect(job.resultId).not.toBe(later.resultId)
  await verifyDownload(later, after)
  await verifyDownload(job, before, second)
  await verifyOffline(job, before)
})

test('a single record exports only selected evidence and repeated requests bind to the same output', async () => {
  const source = async (payload: object) => {
    const { sourceId, version } = (await send('POST', '/sources', 201, { payload })).json<SourceReceipt>()
    return { sourceId, version }
  }
  const text = await source({ kind: 'text', text: '隐🧪摘录禁止外显' })
  const external = await source({ kind: 'external', locator: 'synthetic/private-file.csv' })
  const pin = await record({ kind: 'note', body: '合成文字', sourceRefs: [
    { ...text, locator: { kind: 'text', start: 1, end: 4 } }, external,
  ] })
  const input = selection('record', pin.recordId)
  const key = randomUUID()
  const [view, retry] = await Promise.all([preview(input, { key }), preview(input, { key, actor: second })])
  expect(retry).toEqual(view)
  expect(view).toMatchObject({ counts: { records: 1, steps: 0, distinctRuns: 0 }, external: 1, missing: 0 })
  expect(view.markdown).toContain('🧪摘录')
  expect(view.markdown).toContain('仅外部位置引用')
  for (const value of ['禁止外显', 'private-file', 'synthetic', text.sourceId, external.sourceId]) {
    expect(view.markdown).not.toContain(value)
  }
  const wrong = await send('POST', '/exports/preview', 409, { key, payload: { ...input, versions: [2] } })
  expect(wrong.json()).toMatchObject({ error: { code: 'OPERATION_REUSED' } })
  const receiptKey = randomUUID()
  const [job, replay] = await Promise.all([
    confirm(view, { key: receiptKey }), confirm(view, { key: receiptKey, actor: second }),
  ])
  expect(replay).toEqual(job)
  await send('POST', '/exports', 409, { key: receiptKey, payload: { previewId: view.previewId, allowMissing: true } })
  await verifyDownload(job, view)
})

test('preview, confirmation and every download require the owning account and a live session', async () => {
  const secret = '仅甲可见的合成记录'
  const pin = await record({ kind: 'note', body: secret })
  const input = selection('record', pin.recordId)
  const view = await preview(input)
  const payload = { previewId: view.previewId, allowMissing: false }
  for (const id of [view.previewId, view.snapshotId]) await send('GET', download(id), 404)
  const denied = [
    await send('POST', '/exports/preview', 404, { actor: fixture.beta, payload: input }),
    await send('POST', '/exports', 404, { actor: fixture.beta, payload }),
    await send('POST', '/exports', 403, { actor: { ...fixture.alpha, csrf: fixture.beta.csrf }, payload }),
  ]
  const job = await confirm(view)
  denied.push(
    await send('GET', download(job.resultId), 404, { actor: fixture.beta }),
    await send('GET', download(job.resultId), 401, { actor: null }),
  )
  const actor = await loginAgain()
  await verifyDownload(job, view, actor)
  await send('POST', '/sessions/logout', 204, { actor })
  denied.push(await send('GET', download(job.resultId), 401, { actor }))
  for (const error of denied) {
    for (const value of [secret, pin.recordId, view.previewId, job.resultId, job.sha256]) {
      expect(error.body).not.toContain(value)
    }
  }
  await verifyDownload(job, view)
})

test('unknown pins and unsupported options never silently produce a wider export', async () => {
  const { recordId } = await record({ kind: 'note', body: '合成内容' })
  const payload = selection('record', recordId)
  for (const changed of [
    { versions: [0] }, { targets: [recordId, recordId] }, { versions: [1, 2] }, { formats: ['pdf'] },
    { includeFileIds: [randomUUID()] }, { redactions: ['body'] }, { excludeRefs: [recordId] },
    { spaceId: fixture.beta.spaceId }, { kind: 'template' },
  ]) await send('POST', '/exports/preview', 400, { payload: { ...payload, ...changed } })
  await send('POST', '/exports/preview', 400, { payload, key: '' })
  for (const unknown of [selection('record', randomUUID()), selection('record', recordId, 2), selection('workflow', recordId)]) {
    await send('POST', '/exports/preview', 404, { payload: unknown })
  }
  const view = await preview(payload)
  const approval = { previewId: view.previewId, allowMissing: false }
  await send('POST', '/exports', 400, { payload: { ...approval, markdown: '覆盖预览' } })
  await send('POST', '/exports', 400, { payload: { ...approval, allowMissing: 'false' } })
  await send('POST', '/exports', 400, { key: '', payload: approval })
  await send('GET', download(randomUUID()), 404)
})

async function verifyOffline(job: MarkdownResult, view: MarkdownPreview) {
  const { pool, origin, limits, storage, alpha } = fixture
  const tls = localTls('test')
  const api = secureApi({ pool, origin, limits, storage }, tls)
  const file = join('.local', 'synthetic-' + randomUUID() + '.md')
  try {
    const address = new URL(await api.listen({ host: '127.0.0.1', port: 0 }))
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      get('https://localhost:' + address.port + '/api/v1' + download(job.resultId), {
        family: 4, agent: false, ca: tls.cert, headers: { cookie: alpha.cookie },
      }, response => {
        const chunks: Buffer[] = []
        response.on('error', reject)
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          if (response.statusCode === 200 && response.complete) resolve(Buffer.concat(chunks))
          else reject(new Error('Download incomplete'))
        })
      }).on('error', reject)
    })
    await writeFile(file, bytes, { flag: 'wx' })
  } finally {
    await api.close()
  }
  try {
    const offline = await readFile(file)
    expect(createHash('sha256').update(offline).digest('hex')).toBe(job.sha256)
    expect(new TextDecoder('utf-8', { fatal: true }).decode(offline)).toBe(view.markdown)
  } finally {
    await unlink(file)
  }
}

test('missing pages require explicit confirmation and are distinct from tampering', async () => {
  const data = [Buffer.from('first'), Buffer.from('other')]
  const files = data.map(bytes => ({
    localFileId: randomUUID(), bytes: bytes.length, name: 'private-name.csv', mediaType: 'text/csv',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }))
  const source = (await send('POST', '/sources', 201, { payload: { kind: 'managed', files } })).json<SourceReceipt>()
  for (const [i, file] of source.files.entries()) {
    await send('PUT', '/sources/' + source.sourceId + '/files/' + file.fileId, 200, { payload: data[i]! })
  }
  const targets: MarkdownSelection[] = []
  for (const page of [1, 2]) {
    const row = await record({ kind: 'note', body: '合成图表', sourceRefs: [{
      sourceId: source.sourceId, version: 1, locator: { kind: 'page', page },
    }] })
    targets.push(selection('record', row.recordId))
  }
  const dir = join(fixture.root, fixture.alpha.spaceId)
  const file = join(dir, source.files[1]!.fileId)
  const held = join(dir, randomUUID())
  const alias = join(dir, randomUUID() + '.part')
  await link(file, alias)
  try {
    await send('POST', '/exports/preview', 409, { payload: targets[1]! })
    expect((await lstat(alias)).nlink).toBe(2)
  } finally {
    await unlink(alias).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  await rename(file, held)
  let incomplete: MarkdownPreview
  try {
    expect((await preview(targets[0]!)).missing).toBe(0)
    incomplete = await preview(targets[1]!)
    expect(incomplete.missing).toBe(1)
    expect(incomplete.markdown).toContain('原件缺失')
    expect(incomplete.markdown).not.toContain('private-name')
    await send('POST', '/exports', 409, { payload: { previewId: incomplete.previewId, allowMissing: false } })
    await writeFile(file, Buffer.from('wrong'), { flag: 'wx' })
    try {
      const rejected = await send('POST', '/exports/preview', 409, { payload: targets[1]! })
      expect(rejected.json()).toMatchObject({ error: { code: 'ATTACHMENT_MISSING' } })
    } finally { await unlink(file) }
  } finally { await rename(held, file) }
  const payload = { previewId: incomplete.previewId, allowMissing: true }
  const result = (await send('POST', '/exports', 201, { payload })).json<MarkdownResult>()
  await verifyDownload(result, incomplete)
  expect((await preview(targets[1]!)).missing).toBe(0)
})

test('a historical label left empty by safe rendering is a permanent input error', async () => {
  const saved = (await send('POST', '/workflows', 201, { payload: { question: '\u202e', steps: [] } })).json<WorkflowReceipt>()
  const reply = await send('POST', '/exports/preview', 422, { payload: selection('workflow', saved.workflowId) })
  expect(reply.json()).toMatchObject({ error: { code: 'FORMAT_UNSUPPORTED', retryable: false } })
})
