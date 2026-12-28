import type { SourceReceipt } from '../../contracts/core.ts'
import { createHash, randomUUID } from 'node:crypto'
import { beforeAll, afterAll, expect, test } from 'vitest'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { sourceFixture } from './source-fixture.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { catalog } from '../../server/src/records/catalog.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { Folder } from '../../contracts/catalog.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

async function call(path: string, payload?: object, status = 200, key = randomUUID(), other = false) {
  const { app, origin } = fixture
  const actor = other ? fixture.beta : fixture.alpha
  const response = await app.inject({
    method: !payload ? 'GET' : /^\/records\/[^/]+$/.test(path) ? 'PATCH' : 'POST',
    url: '/api/v1' + path,
    headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key },
    ...(payload ? { payload } : {}),
  })
  expect(response.statusCode, path).toBe(status)
  return response
}

async function note(body: string, relatedIds: string[] = []) {
  return (await call('/records', { kind: 'note', body, relatedIds }, 201)).json<RecordReceipt>()
}
async function read(id: string) {
  return (await call('/records/' + id)).json<RecordDetail>()
}

test('undo a referenced merge only by explicit compensation, preserving later content and links', async () => {
  const first = await note('甲')
  const second = await note('乙')
  const targets = [first, second].map(r => ({ id: r.recordId, baseVersion: r.version }))
  const command = { action: 'merge', targets, reason: '同一页重复整理' }
  await call('/record-commands', { ...command, reason: ' ' }, 400)
  const { items } = (await call('/record-commands', command)).json<{ items: RecordReceipt[] }>()
  const merged = items.find(item => item.recordId === first.recordId)!
  expect((await read(second.recordId)).mergedInto).toBe(first.recordId)
  expect((await read(first.recordId)).mergedIds).toEqual([second.recordId])
  await call('/records/' + first.recordId, { baseVersion: 2, changes: { body: '合并之后补记' } })
  const third = await note('引用合并后的记录', [second.recordId])
  const path = '/revisions/' + merged.revisionId
  await call(path + '/impact', undefined, 404, undefined, true)
  const impact = (await call(path + '/impact')).json()
  expect(impact).toMatchObject({ compensationRequired: true, later: [first.recordId], references: [third.recordId] })
  const undo = { preview: impact.preview, baseVersion: 3, reason: '独立记录，解除合并' }
  await call(path + '/undo', undo, 409)
  expect((await read(second.recordId)).version).toBe(2)
  const key = randomUUID()
  const confirm = { ...undo, confirmCompensation: true }
  await call('/records/' + second.recordId, { baseVersion: 2, changes: { body: '乙更新' } })
  await call(path + '/undo', confirm, 409)
  const secondPreview = (await call(path + '/impact')).json().preview
  const fourth = await note('另一条引用', [first.recordId])
  await call(path + '/undo', { ...confirm, preview: secondPreview }, 409)
  expect((await read(first.recordId)).version).toBe(3)
  const input = { ...confirm, preview: (await call(path + '/impact')).json().preview }
  const receipt = await call(path + '/undo', input, 200, key)
  expect((await call(path + '/undo', input, 200, key)).json()).toEqual(receipt.json())
  expect(await read(first.recordId)).toMatchObject({ version: 4, body: '合并之后补记', mergedIds: [] })
  expect(await read(second.recordId)).toMatchObject({ version: 4, body: '乙更新', mergedInto: null })
  expect((await read(fourth.recordId)).relatedIds).toEqual([first.recordId])
  expect((await read(third.recordId)).relatedIds).toEqual([second.recordId])
  const history = await call('/records/' + first.recordId + '/revisions')
  expect(history.json().items.at(-1)).toMatchObject({ action: 'compensate', undoes: merged.revisionId })
  await call(path + '/undo', { ...input, baseVersion: 4 }, 409)
})

test('splitting partial text retains the remainder and rolls back all children on an invalid range', async () => {
  const text = '甲段🧪乙段剩余'
  const { sourceId, version } = (await call('/sources', { kind: 'text', text }, 201)).json()
  const ref = { sourceId, version }
  const parent = (await call('/records', { kind: 'note', sourceRefs: [ref] }, 201)).json<RecordReceipt>()
  const part = (start: number, end: number) => ({
    kind: 'observation', sourceRefs: [{ ...ref, locator: { kind: 'text', start, end } }],
  })
  const split = { action: 'split', targets: [{ id: parent.recordId, baseVersion: 1 }] }
  const size = async () => (await call('/records')).json().items.length
  const before = await size()
  await call('/record-commands', { ...split, parts: [part(0, 2), part(2, 8)] }, 400)
  expect(await size()).toBe(before)
  expect((await read(parent.recordId)).version).toBe(1)
  const { items } = (await call('/record-commands', { ...split, parts: [part(0, 2), part(2, 5)] })).json()
  expect(items).toHaveLength(3)
  expect(await read(parent.recordId)).toMatchObject({ filing: 'partial', sourceRefs: [ref] })
  expect((await call('/sources/' + sourceId)).json().source.text).toBe(text)
  const child = await read(items[2].recordId)
  expect(child.sourceRefs).toEqual(part(2, 5).sourceRefs)
  expect(child.relatedIds).toEqual([parent.recordId])
  const sub = { ...split, targets: [{ id: child.recordId, baseVersion: 1 }] }
  for (const outside of [part(0, 2), part(3, 6), { kind: 'note', sourceRefs: [ref] }]) {
    await call('/record-commands', { ...sub, parts: [outside] }, 400)
  }
  expect((await read(child.recordId)).version).toBe(1)
  const path = '/revisions/' + items[0].revisionId
  const { preview, blocked } = (await call(path + '/impact')).json()
  expect(blocked).toBeNull()
  await call(path + '/undo', { baseVersion: 2, reason: '重新整理', preview })
  expect((await read(parent.recordId)).filing).toBe('unfiled')
  expect((await read(child.recordId)).filing).toBe('archived')
})

test('only reversed split children on this catalog page stop covering unfiled ranges', async () => {
  const { sourceId } = (await call('/sources', { kind: 'text', text: '先拆再拆剩余' }, 201)).json()
  const ref = { sourceId, version: 1 }
  const parent = (await call('/records', { kind: 'note', sourceRefs: [ref] }, 201)).json<RecordReceipt>()
  async function split(baseVersion: number, start: number) {
    const part = { kind: 'note', sourceRefs: [{ ...ref, locator: { kind: 'text', start, end: start + 2 } }] }
    return (await call('/record-commands', {
      action: 'split', targets: [{ id: parent.recordId, baseVersion }], parts: [part],
    })).json().items
  }
  const [first, old] = await split(1, 0)
  const path = '/revisions/' + first.revisionId
  const { preview } = (await call(path + '/impact')).json()
  await call(path + '/undo', { baseVersion: 2, preview, reason: '改拆另一段' })
  const [, current] = await split(3, 2)
  await call('/record-commands', { action: 'archive', targets: [{ id: current.recordId, baseVersion: 1 }] })
  const inspect = (who = fixture.alpha) => authorized(fixture.pool, who.cookie.slice(who.cookie.indexOf('=') + 1),
    'web', async (db, actor) => {
      await enterBusiness(db)
      const port = catalog(db, actor.spaceId)
      const marked = new Set<string>()
      let after: string | null = null
      do {
        const page = await port.list({ limit: 1, ...(after ? { after } : {}) })
        for (const id of page.undoneSplitIds ?? []) {
          expect(page.items.map(r => r.recordId)).toContain(id)
          marked.add(id)
        }
        after = page.nextCursor
      } while (after)
      return marked
    })
  expect((await inspect()).has(old.recordId)).toBe(true)
  expect((await inspect()).has(current.recordId)).toBe(false)
  expect((await inspect(fixture.beta)).has(old.recordId)).toBe(false)
  expect((await call('/records')).json()).not.toHaveProperty('undoneSplitIds')
  expect((await read(old.recordId)).sourceRefs[0]?.locator).toMatchObject({ start: 0, end: 2 })
  await call('/records/' + old.recordId, { baseVersion: 2, changes: { body: '补记' } })
  expect((await inspect()).has(old.recordId)).toBe(true)
  await call('/revisions/' + old.revisionId + '/restore', { baseVersion: 3, reason: '重新采用第一段' })
  expect((await inspect()).has(old.recordId)).toBe(false)
})

test('a multi-target source link is atomic and remains pinned after source changes', async () => {
  const { sourceId } = (await call('/sources', { kind: 'text', text: '原话' }, 201)).json()
  const records = await Promise.all([note('甲'), note('乙')])
  const targets = records.map(r => ({ id: r.recordId, baseVersion: 1 }))
  const path = '/sources/' + sourceId
  await call(path + '/links', { baseVersion: 1, targets: [targets[0], { ...targets[1], baseVersion: 3 }] }, 409)
  expect((await read(records[0].recordId)).sourceRefs).toEqual([])
  const input = { baseVersion: 1, targets }
  const key = randomUUID()
  await call(path + '/links', input, 200, key)
  await call(path + '/versions', { baseVersion: 1, change: { kind: 'note', note: '补记' } }, 201)
  await call(path + '/links', input, 200, key)
  await call(path + '/links', input, 409)
  for (const r of records) {
    expect(await read(r.recordId)).toMatchObject({ version: 2, sourceRefs: [{ sourceId, version: 1 }] })
  }
})

test('catalog filter counts runs across pages, removing a folder leaves every record intact', async () => {
  const create = { kind: 'experiment', execution: 'ended', confirmExecution: true }
  const ids = []
  for (const body of ['一', '二']) ids.push((await call('/records', { ...create, body }, 201)).json().recordId)
  const project = (await call('/folders', { action: 'create', kind: 'project', label: '合成' })).json<Folder>()
  const input = { action: 'link', id: project.id, baseVersion: 1, recordIds: ids }
  const key = randomUUID()
  await call('/folders', input, 200, key)
  expect((await call('/folders', input, 200, key)).json().version).toBe(2)
  const page = (await call('/records?folderId=' + project.id + '&limit=1')).json()
  expect(page.items).toHaveLength(1)
  expect(page.distinctRunCount).toBe(2)
  await call('/folders', { ...input, baseVersion: 2, action: 'remove', recordIds: [] }, 409)
  await call('/folders', { ...input, baseVersion: 2, action: 'remove' })
  for (const id of ids) expect((await read(id)).runId).toBeTruthy()
})

// Run before restoration creates a 005-only audit reference. This downgrade is for the isolated test DB only.
test('upgrading populated 004 history preserves actor, source, operation receipt and run', async () => {
  const local = cluster('test')
  const key = randomUUID()
  const { sourceId, version } = (await call('/sources', { kind: 'text', text: '合成原件' }, 201)).json()
  const input = { kind: 'experiment', sourceRefs: [{ sourceId, version }], execution: 'ended', confirmExecution: true }
  const result = (await call('/records', input, 201, key)).json<RecordReceipt>()
  const path = '/records/' + result.recordId + '/revisions'
  const before = (await call(path)).json()
  expect(before.items[0].snapshot.runId).toBeTruthy()
  await migrate(local, 4)
  await migrate(local)
  expect((await call(path)).json()).toEqual(before)
  expect((await call('/records', input, 201, key)).json()).toEqual(result)
})

test('content restoration appends a version and never erases real execution or appended events', async () => {
  const { recordId, revisionId } = (await call('/records', { kind: 'experiment', body: '初始记录' }, 201)).json()
  const path = '/records/' + recordId
  const run = (await call(path, { baseVersion: 1, changes: {
    body: '启动', execution: 'running', confirmExecution: true,
  } })).json()
  const event = { kind: 'return', body: '延迟返回', occurred: { precision: 'unknown', localDate: null } }
  const extra = (await call(path, { baseVersion: 2, changes: { event } })).json()
  for (const [item, code] of [[run, 'EXECUTION_CHANGED'], [extra, 'EVENT_RECORDED']] as const) {
    const route = '/revisions/' + item.revisionId
    const impact = (await call(route + '/impact')).json()
    expect(impact).toMatchObject({ blocked: code, compensationRequired: false })
    await call(route + '/undo', { preview: impact.preview, baseVersion: 3, reason: '测试', confirmCompensation: true }, 409)
  }
  const restore = '/revisions/' + revisionId + '/restore'
  const input = { baseVersion: 3, reason: '恢复第一版正文' }
  await call(restore, input, 404, undefined, true)
  await call(restore, { ...input, baseVersion: 2 }, 409)
  await call(restore, { ...input, reason: ' ' }, 400)
  const key = randomUUID()
  const receipt = await call(restore, input, 200, key)
  expect((await call(restore, input, 200, key)).json()).toEqual(receipt.json())
  expect(await read(recordId)).toMatchObject({
    version: 4, body: '初始记录', runId: run.runId, execution: 'running', events: [event],
  })
  const history = (await call(path + '/revisions')).json().items
  expect(history.map((r: { snapshot: RecordDetail }) => r.snapshot.body)).toEqual(['初始记录', '启动', '启动', '初始记录'])
  expect(history.at(-1)).toMatchObject({ action: 'restore', restores: revisionId, reason: input.reason })
})

test('multi-source references survive a lost receipt, concurrent retry and subsequent edits without crossing spaces', async () => {
  const text = (await call('/sources', { kind: 'text', text: '合成原文' }, 201)).json<SourceReceipt>()
  const payload = Buffer.from('合成原件')
  const file = {
    localFileId: randomUUID(), name: 'synthetic.bin', mediaType: 'application/octet-stream',
    bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex'),
  }
  const photo = (await call('/sources', { kind: 'managed', files: [file] }, 201)).json<SourceReceipt>()
  const first = await note('第一条')
  const second = await note('第二条')
  const targets = [first, second].map(r => ({ id: r.recordId, baseVersion: r.version }))
  const sourceRefs = [text, photo].map(({ sourceId, version }) => ({ sourceId, version }))
  const input = { action: 'reference', targets, sourceRefs }
  const key = randomUUID()
  const route = '/record-commands'
  const pending = await call(route, input, 409, key)
  expect(pending.json().error.code).toBe('ATTACHMENT_MISSING')
  for (const { id } of targets) expect(await read(id)).toMatchObject({ version: 1, sourceRefs: [] })

  const { app, origin, alpha } = fixture
  const fileId = photo.files[0]!.fileId
  const received = await app.inject({
    method: 'PUT', url: '/api/v1/sources/' + photo.sourceId + '/files/' + fileId, payload,
    headers: {
      origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf,
      'idempotency-key': randomUUID(), 'content-type': 'application/octet-stream',
    },
  })
  expect(received.statusCode).toBe(200)
  expect(received.json<SourceReceipt>().files[0]).toMatchObject({ fileId, state: 'verified' })

  await call(route, input, 200, key) // Commit, then deliberately discard the reply.
  await call('/records/' + first.recordId, { baseVersion: 2, changes: { body: '后续修改', sourceRefs: [] } })
  const replay = async () => (await call(route, input, 200, key)).json<{ items: RecordReceipt[] }>()
  const [a, b] = await Promise.all([replay(), replay()])
  expect(a).toEqual(b)
  expect(a.items).toHaveLength(2)
  expect(new Set(a.items.map(row => row.revisionId)).size).toBe(2)
  for (const { id } of targets) {
    const receipt = a.items.find(row => row.recordId === id)
    expect(receipt?.version).toBe(2)
    const history = (await call('/records/' + id + '/revisions')).json().items
    expect(history).toHaveLength(id === first.recordId ? 3 : 2)
    expect(history[1]).toMatchObject({ action: 'reference', revisionId: receipt!.revisionId,
      snapshot: { ...receipt, sourceRefs } })
  }
  expect(await read(first.recordId)).toMatchObject({ version: 3, body: '后续修改', sourceRefs: [] })
  const mismatch = await call(route, { ...input, sourceRefs: [sourceRefs[0]] }, 409, key)
  expect(mismatch.json().error.code).toBe('OPERATION_REUSED')
  const denied = await call(route, input, 404, key, true)
  for (const row of a.items) expect(denied.body).not.toContain(row.revisionId)
  expect((await call('/files/' + fileId + '/content')).rawPayload).toEqual(payload)
  await call('/files/' + fileId + '/content', undefined, 404, undefined, true)
})
