import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import { isTemplateVersion, type TemplateVersion } from '../../contracts/template-version.ts'
import { getBuiltInStarterTemplate, listBuiltInStarterCatalog } from '../../modules/templates/index.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Browser = Fixture['alpha']
let f: Fixture
let second: Browser
const path = '/record-templates'
const starter = path + '/starters'
const general = 'general_experiment_run'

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

async function request(url: string, status: number, {
  payload, actor = f.alpha, operation = randomUUID(),
}: { payload?: object, actor?: Browser | null, operation?: string } = {}) {
  const reply = await f.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1' + url,
    headers: {
      origin: f.origin, ...(actor ? { cookie: actor.cookie, 'x-csrf-token': actor.csrf } : {}),
      ...(payload && operation ? { 'idempotency-key': operation } : {}),
    },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, url).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
  } else if (url.startsWith(path)) {
    expect(isTemplateVersion(reply.json())).toBe(true)
  }
  return reply
}

async function install(key: string, operation: string, actor = f.alpha) {
  return (await request(starter, 201, { payload: { key }, operation, actor })).json<TemplateVersion>()
}

// Check durable rows independently of the HTTP response, including accidental business writes.
async function inventory(actor = f.alpha) {
  const { rows: [counts] } = await f.owner.query(`SELECT
    (SELECT count(*)::int FROM field_versions WHERE space_id=$1) AS fields,
    (SELECT count(*)::int FROM template_versions WHERE space_id=$1) AS templates,
    (SELECT count(*)::int FROM operations WHERE space_id=$1) AS receipts,
    (SELECT count(*)::int FROM records WHERE space_id=$1) AS records,
    (SELECT count(*)::int FROM runs WHERE space_id=$1) AS runs,
    (SELECT count(*)::int FROM sample_events WHERE space_id=$1) AS samples,
    (SELECT count(*)::int FROM measurements WHERE space_id=$1) AS measurements,
    (SELECT count(*)::int FROM source_versions WHERE space_id=$1) AS sources,
    (SELECT count(*)::int FROM files WHERE space_id=$1) AS files`, [actor.spaceId])
  return counts!
}

const catalog = listBuiltInStarterCatalog()
test('the install matrix includes the blank layout and all seven inputs', () => {
  expect(catalog.map(item => item.key).sort()).toEqual([
    'blank_record', 'computational_simulation_nosample', 'field_station_observation',
    'general_experiment_run', 'measurement_reading_sheet', 'sample_preparation_batch',
  ])
  expect([...new Set(catalog.flatMap(item => item.inputKinds))].sort())
    .toEqual(['datetime', 'multiple', 'quantity', 'reference', 'single', 'table', 'text'])
})

test.each(catalog)('install $key pins every slot in display order without creating research data', async entry => {
  const { key } = entry
  const before = await inventory()
  const operation = randomUUID()
  const installed = await install(key, operation)
  expect(installed).toMatchObject({ version: 1, removed: false })
  expect(installed.content).toEqual(getBuiltInStarterTemplate(key))
  const slots = installed.content.modules.flatMap(m => m.fields)
  expect(installed.pins.map(pin => pin.key)).toEqual(slots.map(slot => slot.key))
  expect(installed.pins).toHaveLength(entry.fieldCount)
  expect(installed.pins.length === 0).toBe(key === 'blank_record')
  const after = await inventory()
  expect(after).toEqual({
    ...before, templates: before.templates + 1, fields: before.fields + slots.length,
    receipts: before.receipts + slots.length + 2,
  })
  const { rows } = await f.owner.query<FieldVersion & { operation: string }>(
    `SELECT field_id AS "fieldId", field_version_id AS "fieldVersionId", version, definition, operation_id AS operation
       FROM field_versions WHERE space_id=$1 AND field_version_id=ANY($2::uuid[])`,
    [f.alpha.spaceId, installed.pins.map(pin => pin.fieldVersionId)])
  expect(rows).toHaveLength(slots.length)
  for (const [index, pin] of installed.pins.entries()) {
    const row = rows.find(v => v.fieldVersionId === pin.fieldVersionId)
    expect(row).toMatchObject({
      fieldId: pin.fieldId, fieldVersionId: pin.fieldVersionId, version: 1, definition: slots[index]!.definition,
    })
    expect(pin.version).toBe(1)
  }
  const history = await f.owner.query(
    'SELECT operation_id, snapshot FROM template_versions WHERE space_id=$1 AND template_id=$2',
    [f.alpha.spaceId, installed.templateId])
  expect(history.rows).toHaveLength(1)
  expect(history.rows[0]!.snapshot).toEqual(installed)
  const templateOperation: string = history.rows[0]!.operation_id
  const commands = [operation, templateOperation, ...rows.map(r => r.operation)]
  expect(new Set(commands).size).toBe(slots.length + 2)
  const receipts = await f.owner.query(
    'SELECT operation_id,route,payload,result FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
    [f.alpha.spaceId, commands])
  expect(receipts.rows).toHaveLength(commands.length)
  expect(receipts.rows.find(r => r.operation_id === operation)).toEqual({
    operation_id: operation, route: 'POST /api/v1' + starter, payload: { key }, result: installed,
  })
  expect(receipts.rows.find(r => r.operation_id === templateOperation)).toEqual({
    operation_id: templateOperation, route: 'POST /api/v1' + path, result: installed,
    payload: { action: 'create', content: installed.content, pins: installed.pins },
  })
  for (const { operation: id, ...field } of rows) {
    expect(receipts.rows.find(r => r.operation_id === id)).toEqual({
      operation_id: id, route: 'POST /api/v1/field-definitions', payload: { definition: field.definition }, result: field,
    })
  }
  expect((await request(path + '/' + installed.templateId, 200, { actor: second })).json()).toEqual(installed)
})

test('two sessions sharing a command install once and replays never resurrect a removed template', async () => {
  const operation = randomUUID(), before = await inventory()
  const [first, replay] = await Promise.all([install(general, operation), install(general, operation, second)])
  expect(replay).toEqual(first)
  const after = await inventory()
  expect(after.fields).toBe(before.fields + first.pins.length)
  expect(after.templates).toBe(before.templates + 1)
  expect(after.receipts).toBe(before.receipts + first.pins.length + 2)
  const conflict = await request(starter, 409, { operation, payload: { key: 'blank_record' } })
  expect(conflict.json().error.code).toBe('OPERATION_REUSED')
  expect(await inventory()).toEqual(after)
  const { templateId } = first
  const removed = await request(path, 201, { payload: { action: 'remove', templateId, baseVersion: 1 } })
  expect(removed.json()).toEqual({ ...first, removed: true, version: 2 })
  const retired = await inventory()
  expect(await install(general, operation, second)).toEqual(first)
  expect((await request(path + '/' + templateId, 200)).json()).toEqual(removed.json())
  expect((await request(path + '/' + templateId + '?version=1', 200)).json()).toEqual(first)
  expect(await inventory()).toEqual(retired)
})

test('a shared operation key across spaces cannot disclose or reuse any field or template identity', async () => {
  const operation = randomUUID()
  const a = await install(general, operation)
  const b = await install(general, operation, f.beta)
  const identities = (t: TemplateVersion) => [t.templateId, ...t.pins.flatMap(p => [p.fieldId, p.fieldVersionId])]
  const alpha = new Set(identities(a))
  expect(identities(b).some(id => alpha.has(id))).toBe(false)
  for (const [other, actor] of [[a, f.beta], [b, f.alpha]] as const) {
    await request(path + '/' + other.templateId + '?version=1', 404, { actor })
    await request('/field-definitions/' + other.pins[0]!.fieldId + '?version=1', 404, { actor })
    await request(path, 404, { actor, payload: { action: 'remove', templateId: other.templateId, baseVersion: 1 } })
  }
  expect(await install(general, operation)).toEqual(a)
  expect(await install(general, operation, f.beta)).toEqual(b)
})

test('unauthenticated, forged and malformed imports create no field, template or receipt', async () => {
  const before = await inventory(), other = await inventory(f.beta)
  const operation = randomUUID(), payload = { key: general }
  await request(starter, 401, { payload, operation, actor: null })
  await request(starter, 403, { payload, operation, actor: { ...f.alpha, csrf: f.beta.csrf } })
  for (const bad of ['', 'invalid', '00000000-0000-1000-8000-000000000000']) {
    await request(starter, 400, { operation: bad, payload })
  }
  for (const bad of [{}, { key: null }, { key: 'absent' }, { key: 'constructor' }, { key: ' ' + general },
    { ...payload, content: {} }, { ...payload, pins: [] }, { ...payload, spaceId: f.beta.spaceId }]) {
    await request(starter, 400, { operation, payload: bad })
  }
  await request(starter + '?spaceId=' + f.beta.spaceId, 400, { payload, operation })
  expect(await inventory()).toEqual(before)
  expect(await inventory(f.beta)).toEqual(other)
  expect((await install(general, operation)).version).toBe(1)
})

test('the bound web client recovers a lost installation receipt and reads the retired layout', async () => {
  const before = await inventory()
  const keys: string[] = []
  const client = createSessionClient(async (url, init) => {
    const method = init?.method
    if (method !== 'GET' && method !== 'POST') throw new Error('unexpected method')
    const headers = Object.fromEntries(new Headers(init?.headers))
    const response = await f.app.inject({
      method, url: String(url), headers: { ...headers, origin: f.origin, cookie: f.alpha.cookie },
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    })
    if (String(url).endsWith(starter) && response.statusCode === 201) {
      keys.push(headers['idempotency-key']!)
      if (keys.length === 1) throw new Error('synthetic loss after commit')
    }
    const csrf = response.headers['x-csrf-token']
    return new Response(response.body, {
      status: response.statusCode, headers: typeof csrf === 'string' ? { 'x-csrf-token': csrf } : {},
    })
  })
  const port = client.bindTemplates(await client.current(), new AbortController().signal)
  const key = randomUUID()
  await expect(port.install(general, key)).rejects.toMatchObject({ code: 'NETWORK_INTERRUPTED', retryable: true })
  const committed = await inventory()
  const result = await port.install(general, key)
  expect(keys).toEqual([key, key])
  expect(committed).toEqual({ ...before, templates: before.templates + 1,
    fields: before.fields + result.pins.length, receipts: before.receipts + result.pins.length + 2 })
  expect(await inventory()).toEqual(committed)
  const { templateId } = result
  expect((await port.list()).items).toContainEqual({
    templateId, title: result.content.title, version: 1, removed: false,
  })
  const current = await port.read(templateId)
  expect(current).toEqual(result)
  const removed = await port.remove(current, randomUUID())
  expect(removed).toEqual({ ...result, version: 2, removed: true })
  expect((await port.list()).items.some(row => row.templateId === templateId)).toBe(false)
  expect(await port.read(templateId, 1)).toEqual(result)
  expect(await port.read(templateId)).toEqual(removed)
})

test('a deferred database failure rolls back all pins, the template and receipts before same-key retry', async () => {
  const operation = randomUUID(), before = await inventory()
  await f.owner.query(`CREATE FUNCTION synthetic_starter_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic starter interruption'; END $$;
    CREATE CONSTRAINT TRIGGER synthetic_starter_failure AFTER INSERT ON operations
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.route='POST /api/v1/record-templates/starters')
    EXECUTE FUNCTION synthetic_starter_failure()`)
  try {
    const failed = await request(starter, 503, { payload: { key: general }, operation })
    expect(failed.json()).toMatchObject({ error: { code: 'TEMPORARY_FAILURE', retryable: true } })
    expect(failed.body).not.toContain('synthetic starter interruption')
    expect(await inventory()).toEqual(before)
  } finally {
    await f.owner.query('DROP TRIGGER synthetic_starter_failure ON operations; DROP FUNCTION synthetic_starter_failure()')
  }
  const retry = await install(general, operation, second)
  expect(retry.pins.length).toBeGreaterThan(0)
  const after = await inventory()
  expect(after.fields).toBe(before.fields + retry.pins.length)
  expect(after.templates).toBe(before.templates + 1)
  expect(await install(general, operation)).toEqual(retry)
  expect(await inventory()).toEqual(after)
})
