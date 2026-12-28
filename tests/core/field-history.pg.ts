import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { isFieldPage, type FieldPage } from '../../contracts/field-catalog.ts'
import { isFieldVersion, type FieldDefinition, type FieldVersion } from '../../contracts/field-definition.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
type Options = { actor?: Browser, key?: string, payload?: object }
let f: Fixture
let second: Browser
const bath: FieldDefinition = {
  label: '温度 🌡️', meaning: '温度', subject: '合成浴槽', method: '独立探头',
  role: 'actual', timepoint: '开始前', input: { kind: 'quantity', unit: '°C' },
}
const kelvin: FieldDefinition = { ...bath, label: '浴槽温度', input: { kind: 'quantity', unit: 'K' } }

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
    await f.owner.query('DELETE FROM field_versions WHERE space_id IN ($1,$2)', [f.alpha.spaceId, f.beta.spaceId])
  } finally { await f.close() }
})

async function send(path: string, status: number | number[], options: Options = {}) {
  const { actor = f.alpha, key = randomUUID(), payload } = options
  const reply = await f.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1/field-definitions' + path,
    headers: {
      origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && key ? { 'idempotency-key': key } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect([status].flat(), path).toContain(reply.statusCode)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (reply.statusCode < 400 && !payload && !path.startsWith('/')) expect(isFieldPage(reply.json())).toBe(true)
  else if (reply.statusCode < 400) expect(isFieldVersion(reply.json())).toBe(true)
  else expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  return reply
}

async function save(payload: object, key: string = randomUUID(), actor = f.alpha) {
  return (await send('', 201, { payload, key, actor })).json<FieldVersion>()
}

async function versions(fieldId: string, actor = f.alpha) {
  return authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async (db, user) => {
    await enterBusiness(db)
    const result = await db.query('SELECT field_id AS "fieldId", field_version_id AS "fieldVersionId", ' +
      'version, definition, operation_id AS key, author_id=$2 AS own, committed_at IS NOT NULL AS stamped ' +
      'FROM field_versions WHERE field_id=$1 ORDER BY version', [fieldId, user.id])
    return result.rows
  })
}

test('catalog pages contain exactly one latest summary per field and only the current space', async () => {
  const previous = (await send('', 200)).json<FieldPage>().items
  const one = await save({ definition: bath })
  const two = await save({ definition: { ...bath, subject: '合成芯部' } })
  const latest = await save({ fieldId: one.fieldId, baseVersion: 1, definition: kelvin })
  const other = await save({ definition: bath }, randomUUID(), f.beta)
  const expected = [...previous.map(r => r.fieldId), one.fieldId, two.fieldId].sort()
  const seen: FieldPage['items'] = []
  let next: string | null = null
  for (const id of expected) {
    const query: string = '?limit=1' + (next ? '&after=' + next : '')
    const page: FieldPage = (await send(query, 200, { actor: second })).json()
    expect(page.items).toHaveLength(1)
    expect(page.items[0]!.fieldId).toBe(id)
    next = page.next
    expect(next).toBe(id === expected.at(-1) ? null : id)
    seen.push(...page.items)
  }
  expect(seen.find(r => r.fieldId === one.fieldId)).toEqual({
    fieldId: one.fieldId, fieldVersionId: latest.fieldVersionId, version: 2, label: kelvin.label,
    subject: bath.subject, method: bath.method, meaning: bath.meaning, role: bath.role,
  })
  expect(seen.map(r => r.fieldId)).not.toContain(other.fieldId)
  expect((await send('?after=' + expected.at(-1), 200)).json()).toEqual({ items: [], next: null })
  for (const query of ['?limit=0', '?limit=101', '?after=no', '?spaceId=' + f.beta.spaceId]) await send(query, 400)
})

test('a unit and label change preserves both the old read and the original receipt', async () => {
  const firstKey = randomUUID(), updateKey = randomUUID()
  const first = await save({ definition: bath }, firstKey)
  expect(first).toMatchObject({ definition: bath, version: 1 })
  const { fieldId } = first
  const path = '/' + fieldId
  const command = { fieldId, baseVersion: 1, definition: kelvin }
  const next = await save(command, updateKey, second)
  expect(next).toMatchObject({ fieldId, version: 2, definition: kelvin })
  expect(next.fieldVersionId).not.toBe(first.fieldVersionId)
  expect(await save({ definition: bath }, firstKey, second)).toEqual(first)
  expect(await save(command, updateKey)).toEqual(next)
  const changed = await send('', 409, { key: updateKey, payload: { ...command, definition: bath } })
  expect(changed.json().error.code).toBe('OPERATION_REUSED')
  expect((await send(path + '?version=1', 200)).json()).toEqual(first)
  expect((await send(path + '?version=2', 200, { actor: second })).json()).toEqual(next)
  expect((await send(path, 200)).json()).toEqual(next)
  expect(await versions(fieldId)).toEqual([
    { ...first, key: firstKey, own: true, stamped: true }, { ...next, key: updateKey, own: true, stamped: true },
  ])
  for (const v of ['3', '2147483647']) await send(path + '?version=' + v, 404)
  for (const v of ['0', '-1', '1.5', '1e0', '2147483648']) await send(path + '?version=' + v, 400)
  await send('/' + randomUUID(), 404)
})

test('two sessions racing the same baseline append once and the losing operation has no receipt', async () => {
  const first = await save({ definition: bath })
  const { fieldId } = first
  const requests = [f.alpha, second].map((actor, i) => ({
    actor, key: randomUUID(), payload: { fieldId, baseVersion: 1, definition: { ...bath, label: '合成读数 ' + i } },
  }))
  const answers = await Promise.all(requests.map(options => send('', [201, 409], options)))
  expect(answers.map(r => r.statusCode).sort()).toEqual([201, 409])
  const index = answers.findIndex(r => r.statusCode === 201)
  const winner = requests[index]!, loser = requests[1 - index]!
  expect(answers[1 - index]!.json().error.code).toBe('VERSION_CONFLICT')
  const latest = answers[index]!.json<FieldVersion>()
  expect(latest).toMatchObject({ fieldId, version: 2, definition: winner.payload.definition })
  expect((await send('/' + fieldId, 200)).json()).toEqual(latest)
  expect(await save(winner.payload, winner.key, loser.actor)).toEqual(latest)
  expect(await versions(fieldId)).toEqual([
    { ...first, key: expect.any(String), own: true, stamped: true },
    { ...latest, key: winner.key, own: true, stamped: true },
  ])
  const unused = await f.owner.query('SELECT 1 FROM operations WHERE space_id=$1 AND operation_id=$2',
    [f.alpha.spaceId, loser.key])
  expect(unused.rowCount).toBe(0)
})

test('different semantics require a new identity and ambiguous choices never enter storage', async () => {
  const first = await save({ definition: bath })
  const { fieldId } = first
  const sameName = { ...bath, subject: '合成样品芯部' }
  for (const definition of [sameName, { ...bath, meaning: '温差' }, { ...bath, method: '红外测温' },
    { ...bath, role: 'planned' }, { ...bath, timepoint: '结束时' }, { ...bath, reference: '合成参照' },
    { ...bath, input: { kind: 'text' } }]) {
    await send('', 400, { payload: { fieldId, baseVersion: 1, definition } })
  }
  const distinct = await save({ definition: sameName })
  expect(distinct.fieldId).not.toBe(fieldId)
  expect(distinct.definition).toEqual(sameName)
  expect((await send('/' + fieldId, 200)).json()).toEqual(first)
  expect(await versions(fieldId)).toHaveLength(1)
  const invalid = [
    { kind: 'single', options: [] },
    { kind: 'multiple', options: ['甲', ' 甲 '] },
    { kind: 'table', columns: [{ key: 'mode', label: '方式', input: { kind: 'single', options: ['é', 'e\u0301'] } }] },
  ]
  const key = randomUUID()
  for (const input of invalid) await send('', 400, { key, payload: { definition: { ...bath, input } } })
  const valid: FieldDefinition = { ...bath, input: { kind: 'single', options: [' 合成甲 ', '合成乙'] } }
  expect((await save({ definition: valid }, key)).definition).toEqual(valid)
})

test('foreign IDs remain invisible even on a versioned write and the business role cannot rewrite history', async () => {
  const key = randomUUID()
  const first = await save({ definition: bath }, key)
  const { fieldId } = first
  const actor = f.beta
  await send('/' + fieldId, 404, { actor })
  await send('/' + fieldId + '?version=1', 404, { actor })
  const denied = await send('', 404, { actor, payload: { fieldId, baseVersion: 1, definition: kelvin } })
  expect(denied.body).not.toContain(bath.subject)
  const foreign = await save({ definition: bath }, key, actor)
  expect(foreign.fieldId).not.toBe(fieldId)
  expect(await versions(fieldId, actor)).toEqual([])
  expect(await versions(foreign.fieldId)).toEqual([])
  for (const sql of ['UPDATE field_versions SET definition=definition WHERE field_id=$1',
    'DELETE FROM field_versions WHERE field_id=$1']) {
    await expect(authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      return db.query(sql, [fieldId])
    })).rejects.toMatchObject({ code: '42501' })
  }
  expect((await send('/' + fieldId, 200)).json()).toEqual(first)
  expect((await send('/' + foreign.fieldId, 200, { actor })).json()).toEqual(foreign)
})
