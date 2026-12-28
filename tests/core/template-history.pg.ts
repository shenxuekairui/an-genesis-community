import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import { exampleBlankStarterTemplate } from '../../contracts/record-template-fixture.ts'
import { isTemplatePage, type TemplatePage } from '../../contracts/template-catalog.ts'
import { isTemplateVersion, type TemplateVersion } from '../../contracts/template-version.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
type Options = { actor?: Browser, key?: string, payload?: object }
let f: Fixture
let second: Browser
const path = '/record-templates'
const celsius: FieldDefinition = {
  label: '温度', meaning: '温度', subject: '合成浴槽', method: '探头', role: 'planned',
  timepoint: '开始前', input: { kind: 'quantity', unit: '°C' },
}
const kelvin: FieldDefinition = { ...celsius, input: { kind: 'quantity', unit: 'K' } }
const blank = (title: string) => ({ content: { ...exampleBlankStarterTemplate(), title }, pins: [] })
function layout({ definition, fieldId, fieldVersionId, version }: FieldVersion) {
  const key = 'temperature'
  return {
    content: { key: 'setup', title: '合成条件', modules: [{
      key: 'settings', label: '设定', hidden: true,
      fields: [{ key, definition, hidden: true, archivePrompt: true, compare: true }],
    }] },
    pins: [{ key, fieldId, fieldVersionId, version }],
  }
}

beforeAll(async () => {
  f = await sourceFixture()
  const login = await f.app.inject({
    method: 'POST', url: '/api/v1/sessions', headers: { origin: f.origin }, payload: f.admin,
  })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  second = { cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']), spaceId: f.alpha.spaceId }
  expect(second.cookie !== f.alpha.cookie).toBe(true)
})

afterAll(async () => {
  if (!f) return
  try {
    const spaces = [f.alpha.spaceId, f.beta.spaceId]
    await f.owner.query('DELETE FROM template_versions WHERE space_id IN ($1,$2)', spaces)
    await f.owner.query('DELETE FROM field_versions WHERE space_id IN ($1,$2)', spaces)
  } finally { await f.close() }
})

async function send(url: string, status: number | number[], options: Options = {}) {
  const { actor = f.alpha, key = randomUUID(), payload } = options
  const reply = await f.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1' + url,
    headers: {
      origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && key ? { 'idempotency-key': key } : {}),
    }, ...(payload ? { payload } : {}),
  })
  expect([status].flat(), url).toContain(reply.statusCode)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (reply.statusCode >= 400) {
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  } else if (url.startsWith(path + '/') || (url === path && payload)) {
    expect(isTemplateVersion(reply.json())).toBe(true)
  } else if (url.startsWith(path)) {
    expect(isTemplatePage(reply.json())).toBe(true)
  }
  return reply
}

async function save(payload: object, key: string = randomUUID(), actor = f.alpha) {
  return (await send(path, 201, { payload, key, actor })).json<TemplateVersion>()
}

async function field(payload: object, actor = f.alpha) {
  return (await send('/field-definitions', 201, { payload, actor })).json<FieldVersion>()
}

async function history(templateId: string, actor = f.alpha) {
  return authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async (db, user) => {
    await enterBusiness(db)
    return (await db.query('SELECT snapshot, operation_id AS key, author_id=$2 AS own, committed_at IS NOT NULL AS stamped ' +
      'FROM template_versions WHERE template_id=$1 ORDER BY version', [templateId, user.id])).rows
  })
}

test('database rejects an unbound slot, a foreign version and a rewritten removal even without the HTTP guard', async () => {
  const local = await field({ definition: celsius })
  const foreign = await field({ definition: celsius }, f.beta)
  const row = await save({ action: 'create', ...layout(local) })
  const insert = (snapshot: TemplateVersion) =>
    authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async (db, actor) => {
      await enterBusiness(db)
      await db.query(`INSERT INTO template_versions(space_id,template_id,version,author_id,operation_id,snapshot)
        VALUES(current_space(),$1,$2,$3,$4,$5)`,
      [snapshot.templateId, snapshot.version, actor.id, randomUUID(), snapshot])
    })
  const next = { ...row, version: 2 }
  const substituted = structuredClone(next)
  substituted.content.modules[0]!.fields[0]!.definition = kelvin
  for (const changed of [{ ...next, pins: [] }, { ...next, ...layout(foreign) }, substituted,
    { ...next, removed: true, content: { ...next.content, title: '丢弃原版' } }]) {
    await expect(insert(changed)).rejects.toMatchObject({ code: '23514' })
  }
  expect(await history(row.templateId)).toHaveLength(1)
  await save({ action: 'remove', templateId: row.templateId, baseVersion: 1 })
  await expect(insert({ ...row, version: 3 })).rejects.toMatchObject({ code: '23514' })
  expect(await history(row.templateId)).toHaveLength(2)
})

test('hidden definitions stay pinned across unit changes, removal and old operation replays', async () => {
  const c = await field({ definition: celsius })
  const create = { action: 'create', ...layout(c) }
  const a = randomUUID(), b = randomUUID(), d = randomUUID()
  const first = await save(create, a)
  const { templateId } = first
  const url = path + '/' + templateId
  expect(first).toEqual({ templateId, version: 1, removed: false, ...layout(c) })
  const k = await field({ fieldId: c.fieldId, baseVersion: 1, definition: kelvin })
  expect((await send(url, 200)).json()).toEqual(first)
  const revise = { action: 'revise', templateId, baseVersion: 1, ...layout(k) }
  const changed = await save(revise, b, second)
  expect(changed).toEqual({ templateId, version: 2, removed: false, ...layout(k) })
  const remove = { action: 'remove', templateId, baseVersion: 2 }
  const removed = await save(remove, d)
  expect(removed).toEqual({ ...changed, version: 3, removed: true })
  expect(await save(create, a, second)).toEqual(first)
  expect(await save(revise, b)).toEqual(changed)
  expect(await save(remove, d, second)).toEqual(removed)
  const reused = await send(path, 409, { payload: { action: 'create', ...blank('不同内容') }, key: a })
  expect(reused.json().error.code).toBe('OPERATION_REUSED')
  for (const payload of [revise, remove]) await send(path, 409, { payload: { ...payload, baseVersion: 3 } })
  expect((await send(url, 200)).json()).toEqual(removed)
  for (const snapshot of [first, changed, removed]) {
    expect((await send(url + '?version=' + snapshot.version, 200, { actor: second })).json()).toEqual(snapshot)
  }
  await send(url + '?version=4', 404)
  for (const version of ['-1', '0', '2.5', '1e0', '2147483648']) await send(url + '?version=' + version, 400)
  expect(await history(templateId)).toEqual([
    { snapshot: first, key: a, own: true, stamped: true }, { snapshot: changed, key: b, own: true, stamped: true },
    { snapshot: removed, key: d, own: true, stamped: true },
  ])
})

test('parallel edits append one revision and the losing key can be used after reloading', async () => {
  const { templateId } = await save({ action: 'create', ...blank('合成空白') })
  const writers = [f.alpha, second].map((actor, i) => ({
    actor, key: randomUUID(), payload: { action: 'revise', templateId, baseVersion: 1, ...blank('同基线修改 ' + i) },
  }))
  const answers = await Promise.all(writers.map(options => send(path, [201, 409], options)))
  expect(answers.map(r => r.statusCode).sort()).toEqual([201, 409])
  const index = answers.findIndex(r => r.statusCode === 201)
  const winner = writers[index]!, loser = writers[1 - index]!
  expect(answers[1 - index]!.json().error.code).toBe('VERSION_CONFLICT')
  const head = answers[index]!.json<TemplateVersion>()
  expect(head).toMatchObject({ version: 2, templateId, content: winner.payload.content })
  expect((await send(path + '/' + templateId, 200)).json()).toEqual(head)
  expect(await save(winner.payload, winner.key, loser.actor)).toEqual(head)
  expect(await history(templateId)).toHaveLength(2)
  await send(path, 409, { payload: { action: 'remove', templateId, baseVersion: 1 } })
  const updated = await save({ ...loser.payload, baseVersion: 2 }, loser.key, loser.actor)
  expect(updated).toMatchObject({ version: 3, content: loser.payload.content })
  expect(await history(templateId)).toHaveLength(3)
})

test('reject untrusted metadata and missing, foreign or substituted definitions before recording any receipt', async () => {
  const local = await field({ definition: celsius })
  const other = await field({ definition: { ...celsius, subject: '同名芯部' } })
  const foreign = await field({ definition: celsius }, f.beta)
  const create = { action: 'create', ...layout(local) }
  const before = (await send(path + '?includeRemoved=true', 200)).json()
  const key = randomUUID()
  await send(path, 400, { payload: create, key: '' })
  for (const patch of [
    { authorId: randomUUID() }, { removed: true }, { content: { ...create.content, values: [0] } },
    { pins: [] }, { pins: [...create.pins, ...create.pins] }, { pins: layout(other).pins }, layout(foreign),
    { pins: layout({ ...local, fieldVersionId: randomUUID() }).pins },
    { pins: layout({ ...local, fieldId: other.fieldId }).pins }, { pins: layout({ ...local, version: 2 }).pins },
    { content: layout({ ...local, definition: kelvin }).content },
  ]) await send(path, 400, { key, payload: { ...create, ...patch } })
  expect((await send(path + '?includeRemoved=true', 200)).json()).toEqual(before)
  const result = await save(create, key)
  expect(result).toMatchObject({ version: 1, ...layout(local) })
  await send(path, 400, { payload: { action: 'remove', templateId: result.templateId, baseVersion: 1, ...layout(local) } })
  expect(await history(result.templateId)).toHaveLength(1)
})

test('foreign histories are invisible and the application role cannot rewrite its own template history', async () => {
  const actor = f.beta, key = randomUUID()
  const first = await save({ action: 'create', ...blank('甲账号合成草案') }, key)
  const { templateId } = first
  const another = await save({ action: 'create', ...blank('乙账号合成草案') }, key, actor)
  expect(another.templateId).not.toBe(templateId)
  expect(await history(templateId, actor)).toEqual([])
  expect(await history(another.templateId)).toEqual([])
  await send(path + '/' + templateId, 404, { actor })
  await send(path + '/' + templateId + '?version=1', 404, { actor })
  for (const command of [{ action: 'remove' }, { action: 'revise', ...blank('越权') }]) {
    const denied = await send(path, 404, { actor, payload: { ...command, templateId, baseVersion: 1 } })
    expect(denied.body).not.toContain(first.content.title)
  }
  for (const sql of ['UPDATE template_versions SET snapshot=snapshot WHERE template_id=$1',
    'DELETE FROM template_versions WHERE template_id=$1']) {
    await expect(authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return db.query(sql, [templateId])
    })).rejects.toMatchObject({ code: '42501' })
  }
  expect((await send(path + '/' + templateId, 200)).json()).toEqual(first)
})

test('catalog filters only after selecting heads, paginates by stable key and exposes no foreign content', async () => {
  const actor = f.beta
  const previous = (await send(path + '?includeRemoved=true', 200, { actor })).json<TemplatePage>().items
  const { templateId } = await save({ action: 'create', ...blank('先前标题') }, randomUUID(), actor)
  const current = await save({ action: 'revise', templateId, baseVersion: 1, ...blank('当前标题') }, randomUUID(), actor)
  const gone = await save({ action: 'create', ...blank('合成可移除模板') }, randomUUID(), actor)
  const removed = await save({ action: 'remove', templateId: gone.templateId, baseVersion: 1 }, randomUUID(), actor)
  await save({ action: 'create', ...blank('甲账号不应可见') })
  const summary = (t: TemplateVersion) => ({
    templateId: t.templateId, title: t.content.title, removed: t.removed, version: t.version,
  })
  const all = [...previous, summary(current), summary(removed)]
  all.sort((a, b) => a.templateId.localeCompare(b.templateId))
  expect((await send(path + '?includeRemoved=false', 200, { actor })).json())
    .toEqual({ items: all.filter(t => !t.removed), next: null })
  for (const includeRemoved of [false, true]) {
    const expected = includeRemoved ? all : all.filter(item => !item.removed)
    const query = path + '?limit=1' + (includeRemoved ? '&includeRemoved=true' : '')
    for (let i = 0; i <= expected.length; i++) {
      const after = i ? '&after=' + expected[i - 1]!.templateId : ''
      const page = (await send(query + after, 200, { actor })).json()
      expect(page).toEqual({
        items: expected.slice(i, i + 1), next: i + 1 < expected.length ? expected[i]!.templateId : null,
      })
    }
  }
  for (const query of ['?spaceId=' + actor.spaceId, '?after=bad', '?limit=0', '?limit=101', '?includeRemoved=all']) {
    await send(path + query, 400)
  }
})
