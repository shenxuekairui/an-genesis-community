import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { Folder } from '../../contracts/catalog.ts'
import type { Reading } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { StructuredCriteria, StructuredPage } from '../../contracts/structured-search.ts'
import { business, clearLedger, type Actor, type Fixture } from './batch-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

let fx: Fixture
const keyword = 'E-018 苹果酸'
const field = { label: 'pH', unit: 'pH', min: '2.5', max: '2.5' }
const path = '/search/structured'

async function post<T>(who: Actor, route: string, payload: object, status = 201) {
  const response = await fx.app.inject({
    method: 'POST', url: '/api/v1' + route, payload,
    headers: { origin: fx.origin, cookie: who.cookie, 'x-csrf-token': who.csrf, 'idempotency-key': randomUUID() },
  })
  expect(response.statusCode, route).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  return response.json<T>()
}

async function seed(who: Actor, filename: string) {
  const { sourceId } = await post<{ sourceId: string }>(who, '/sources', {
    kind: 'external', locator: 'synthetic://' + filename, details: { filename },
  })
  async function run(raw?: string, unit = 'pH') {
    const record = await post<RecordReceipt>(who, '/records', { kind: 'experiment', body: keyword,
      sourceRefs: [{ sourceId, version: 1 }], execution: 'ended', confirmExecution: true })
    const reading: Reading = raw === undefined ? { label: 'pH', status: 'not_detected' }
      : { label: 'pH', raw, unit, status: 'quantified' }
    await post(who, '/measurements', { record, label: '合成测量', readings: [reading], assets: [] })
    return record.recordId
  }
  async function link(kind: Folder['kind'], recordIds: string[]) {
    const { id } = await post<Folder>(who, '/folders', { action: 'create', kind, label: '同名归属' }, 200)
    const linked = await post<Folder>(who, '/folders', { action: 'link', id, baseVersion: 1, recordIds }, 200)
    expect(linked.recordIds).toEqual([...recordIds].sort())
    return id
  }
  const both = await run('2.50')
  const middle = await run('2.500000000000000001')
  const upper = await run('2.60')
  const wrongUnit = await run('2.50', 'PH')
  const undetected = await run()
  const project = await link('project', [both, middle, wrongUnit, undetected])
  const series = await link('series', [both, upper])
  return { project, series, both, middle, upper, wrongUnit, undetected, sourceId, filename }
}

let a: Awaited<ReturnType<typeof seed>>
let b: typeof a
beforeAll(async () => {
  fx = await sourceFixture()
  a = await seed(fx.alpha, 'alpha.csv')
  b = await seed(fx.beta, 'beta.csv')
})
afterAll(async () => {
  if (!fx) return
  try {
    // A failing isolation assertion must not leave even a removed view
    // blocking the next fixture's 025 downgrade.
    await fx.owner.query('DELETE FROM structured_views WHERE space_id=$1', [fx.beta.spaceId])
    await clearLedger(fx)
  } finally { await fx.close() }
})

function search(who: Actor, folderId: string, change: StructuredCriteria = {}, checkRecordId?: string) {
  const criteria = { keyword, field, execution: 'ended', folderId, ...change }
  return post<StructuredPage>(who, path, { mode: 'confirmed', criteria, ...(checkRecordId && { checkRecordId }) }, 200)
}

test('same-name projects and series retain distinct membership, exact range edges and original units', async () => {
  const range = { ...field, max: '2.6' }
  async function ids(folder: string, change: StructuredCriteria, expected: string[]) {
    const page = await search(fx.alpha, folder, change)
    expect(page.items.map(hit => hit.recordId)).toEqual([...expected].sort())
    expect(page).toMatchObject({ totalMatched: expected.length, distinctRunCount: expected.length, nextCursor: null })
  }
  await ids(a.project, { field: range }, [a.both, a.middle])
  await ids(a.series, { field: range }, [a.both, a.upper])
  await ids(a.project, { field: { ...range, minExclusive: true, maxExclusive: true } }, [a.middle])
  await ids(a.series, { field: { ...range, minExclusive: true, maxExclusive: true } }, [])
  await ids(a.project, { field: { ...field, unit: 'PH' } }, [a.wrongUnit])
  await ids(a.project, { field: { label: 'pH', detection: 'not_detected' } }, [a.undetected])
  await ids(a.project, { execution: 'running' }, [])
})

test('a foreign scope cannot supply records, sources, membership, a continuation or a saved view', async () => {
  const beta = await search(fx.beta, b.project, {}, a.both)
  expect(beta).toMatchObject({ includesChecked: false, totalMatched: 1, distinctRunCount: 1,
    items: [{ recordId: b.both, sources: [{ sourceId: b.sourceId, label: b.filename }] }] })
  for (const folderId of [a.project, a.series]) {
    expect(await search(fx.beta, folderId, {}, a.both)).toMatchObject({
      includesChecked: false, totalMatched: 0, distinctRunCount: 0, items: [], nextCursor: null,
    })
    await post(fx.beta, '/search/views', { action: 'create', settings: {
      criteria: { folderId }, mode: 'confirmed', label: '合成范围', pinned: false,
      presentation: 'cards', columns: null, showCommon: false,
    } }, 404)
  }
  expect(await post(fx.beta, '/search/views/list', {}, 200)).toEqual({ items: [], nextCursor: null })
  const criteria = { keyword, field: { ...field, max: '2.6' }, folderId: a.project }
  const request = { mode: 'confirmed', criteria, limit: 1 }
  const first = await post<StructuredPage>(fx.alpha, path, request, 200)
  expect(first.nextCursor).toBeTruthy()
  const next = { ...request, cursor: first.nextCursor }
  await post(fx.alpha, path, { ...next, criteria: { ...criteria, folderId: a.series } }, 400)
  await post(fx.beta, path, next, 400)
  const tail = await post<StructuredPage>(fx.alpha, path, next, 200)
  expect([...first.items, ...tail.items].map(hit => hit.recordId)).toEqual([a.both, a.middle].sort())
  expect(tail.nextCursor).toBeNull()
})

type Statement = { text: string, values: unknown[] }
const declaration = 'DECLARE structured_hits NO SCROLL CURSOR FOR '

// Observe only this fixture's single HTTP request. Forward every call unchanged
// and keep only the cursor and related-source statements, with their real binds.
async function captureSearch() {
  const statements: Statement[] = []
  let restore = () => {}
  function observe(db: PoolClient) {
    const query = db.query
    restore = () => { db.query = query }
    db.query = new Proxy(query, {
      apply(target, client, args) {
        const [text, values] = args
        if (typeof text === 'string' && Array.isArray(values) &&
            (text.startsWith(declaration) || text.trimStart().startsWith('WITH pins AS'))) {
          statements.push({ text, values })
        }
        return Reflect.apply(target, client, args)
      },
    })
  }
  fx.pool.once('acquire', observe)
  try {
    const result = await search(fx.alpha, a.project)
    expect(result).toMatchObject({ totalMatched: 1, distinctRunCount: 1, items: [{
      recordId: a.both, keywordReason: '正文', value: { raw: '2.50', unit: 'pH', status: 'confirmed' },
      sources: [{ sourceId: a.sourceId, label: a.filename }],
    }] })
    expect(statements).toHaveLength(2)
    const cursor = statements[0]!
    const pins = statements[1]!
    expect(cursor.text.startsWith(declaration)).toBe(true)
    expect(cursor.values).toEqual(['pH', 'pH', keyword, 'ended', a.project, undefined, false])
    expect(pins.text.trimStart().startsWith('WITH pins AS')).toBe(true)
    expect(pins.values).toEqual([[a.both]])
    return { cursor, pins }
  } finally {
    fx.pool.off('acquire', observe)
    restore()
  }
}

type Plan = {
  'Node Type': string, 'Relation Name'?: string, 'Index Name'?: string, 'Plan Rows': number,
  'Actual Rows'?: number, 'Actual Loops'?: number, 'Shared Hit Blocks'?: number, 'Shared Read Blocks'?: number,
  Plans?: Plan[],
}

function flatten(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(flatten)]
}

test('EXPLAIN the scoped HTTP cursor and analyze its exact SELECT and pinned source query as eln_app', async () => {
  const { cursor, pins } = await captureSearch()
  await business(fx, fx.alpha, async ({ db }) => {
    expect((await db.query(`SELECT current_user AS role, current_space() AS space,
      row_security_active('records'::regclass) AND row_security_active('measurements'::regclass)
        AND row_security_active('source_versions'::regclass) AS restricted`)).rows)
      .toEqual([{ role: 'eln_app', space: fx.alpha.spaceId, restricted: true }])

    async function explain(label: string, statement: Statement, relations: string[], actual?: number) {
      const options = actual === undefined ? 'FORMAT JSON' : 'ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON'
      const result = await db.query<{ 'QUERY PLAN': { Plan: Plan, 'Execution Time'?: number }[] }>(
        'EXPLAIN (' + options + ') ' + statement.text, statement.values)
      const report = result.rows[0]!['QUERY PLAN'][0]!
      const root = report.Plan
      const scans = flatten(root).filter(node => node['Relation Name'])
      expect(scans.map(node => node['Relation Name'])).toEqual(expect.arrayContaining(relations))
      if (actual !== undefined) {
        expect(root['Actual Rows']).toBe(actual)
        expect(root['Shared Hit Blocks']).toBeGreaterThanOrEqual(0)
        expect(report['Execution Time']).toBeGreaterThanOrEqual(0)
      }
      // Small synthetic tables may use sequential scans. Report the planner's
      // choice and work without printing filter values or imposing timings.
      console.log('B04 ' + label, JSON.stringify({
        root: root['Node Type'], estimate: root['Plan Rows'], rows: root['Actual Rows'],
        hits: root['Shared Hit Blocks'], reads: root['Shared Read Blocks'], ms: report['Execution Time'],
        scans: scans.map(n => [n['Relation Name'], n['Node Type'], n['Index Name'], n['Actual Rows'], n['Actual Loops']]),
      }))
    }

    // A DECLARE can use a different plan. Keep its own EXPLAIN separate
    // from the measured inner SELECT. Decimal filtering happens in queryPage.
    const relations = ['records', 'revisions', 'measurements', 'folder_records', 'folders']
    await explain('portal', cursor, relations)
    await explain('candidate SELECT', { ...cursor, text: cursor.text.slice(declaration.length) }, relations, 2)
    await explain('page sources', pins, ['record_sources', 'source_versions', 'measurements'], 1)
  })
})
