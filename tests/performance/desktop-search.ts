import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { Locator, Page, Request } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { structuredPage } from '../../contracts/structured-search.ts'
import type { Query } from './fixture.ts'
import { displayCode } from './local-workload.ts'
import { clockedConfirmation, type SearchDriver } from './measure.ts'

const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true })
const field = (root: Locator, name: string) => root.getByLabel(name, { exact: true })
const choice = (root: Locator, name: string) => root.getByRole('combobox', { name, exact: true })

// measureQueries owns the preparation and confirmation deadlines. Bound each
// Playwright action too, so a stalled step cannot keep clicking into the next.
function budget(signal: AbortSignal, start = performance.now()) {
  const end = start + 15_000
  return () => {
    signal.throwIfAborted()
    return { timeout: Math.max(1, Math.ceil(end - performance.now())) }
  }
}
type Budget = ReturnType<typeof budget>

type Mark = (name: string) => void
async function findPage(page: Page, remaining: Budget, signal: AbortSignal, mark: Mark) {
  mark('catalog')
  const catalog = page.getByTestId('catalog-workspace')
  if (!await catalog.isVisible()) {
    const navigation = page.getByRole('navigation', { name: '实验手记', exact: true })
    // First mount finishes its normal catalog bootstrap with the calendar.
    // Switching tabs earlier can make it replay an unsolicited blank search.
    const open = button(navigation, '记录与日历')
    if (await catalog.count()) await open.click(remaining())
    else {
      signal.throwIfAborted()
      let ready!: () => void
      const loaded = new Promise<void>(resolve => { ready = resolve })
      function mounted(request: Request) {
        if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/v1/calendar') ready()
      }
      function detach() {
        page.off('requestfinished', mounted)
        signal.removeEventListener('abort', detach)
        ready()
      }
      page.on('requestfinished', mounted)
      signal.addEventListener('abort', detach, { once: true })
      try {
        await open.click(remaining())
        mark('calendar')
        await loaded
      } finally { detach() }
    }
  }
  mark('find-tab')
  const tab = catalog.getByRole('tab', { name: '全局查找', exact: true })
  if (await tab.getAttribute('aria-selected', remaining()) !== 'true') await tab.click(remaining())
  const find = catalog.getByTestId('find-view')
  await find.waitFor(remaining())
  return find
}

async function prepare(find: Locator, input: Query, remaining: Budget, mark: Mark) {
  mark('criteria')
  // Both live readers use pages of 30. The structured reader omits this
  // default on the wire. Never substitute another page size for the host.
  assert(input.body.limit === 30 && !input.body.cursor)
  const panel = find.getByRole('region', { name: '字段查询与智能视图', exact: true })
  const collapse = button(panel, '收起结果')
  if (await collapse.isVisible()) await collapse.click(remaining())
  if (input.path === '/search/structured') {
    const { keyword, execution, field: range } = input.body.criteria
    assert(input.body.mode === 'confirmed' && keyword && execution && range?.unit && range.min && range.max)
    // Remove any old cards even on consecutive identical criteria. Submitting
    // the same signature must still mount a new QueryResults instance.
    await panel.locator('li[data-record-id]').first().waitFor({ ...remaining(), state: 'detached' })
    const submit = button(panel, '查询全库')
    if (!await submit.isVisible()) await panel.getByText('设置字段、范围和样品', { exact: true }).click(remaining())
    mark('structured-fields')
    await field(panel, '记录关键词').fill(keyword, remaining())
    await choice(panel, '执行状态').selectOption(execution, remaining())
    await field(panel, '字段名').fill(range.label, remaining())
    await field(panel, '原单位').fill(range.unit, remaining())
    await field(panel, '下限').fill(range.min, remaining())
    await field(panel, '上限').fill(range.max, remaining())
    return { submit, body: input.body, previous: '' }
  }

  const body = { ...input.body, query: displayCode(input.body.query) }
  const { filters, mode, query } = body
  const kind = filters?.kinds?.[0]
  assert(mode === 'literal' && filters?.kinds?.length === 1 && (kind === 'experiment' || kind === 'file'))
  const expand = button(find, '更多查找条件')
  if (await expand.getAttribute('aria-expanded', remaining()) !== 'true') await expand.click(remaining())
  const options = find.getByRole('region', { name: '更多查找条件', exact: true })
  mark('mode')
  await choice(options, '匹配方式').selectOption(mode, remaining())
  mark('kind')
  await choice(options, '查找类型').selectOption(kind, remaining())
  mark('dates')
  await field(options, '起始日期').fill(filters.dateFrom ?? '', remaining())
  await field(options, '结束日期').fill(filters.dateTo ?? '', remaining())
  mark('keyword')
  await field(find, '关键词、实验编号或文件名').fill(query, remaining())
  mark('summary')
  const previous = await find.getByTestId('find-summary-bar').innerText(remaining())
  return { submit: button(find, '查找'), body, previous }
}

type Hit = { id: string, label: string, matchKind: string }
type LiteralPage = {
  scope: { query: string, mode: string, dateFrom: string | null, dateTo: string | null }
  items: Hit[], asOf: string, totalMatched: number
}

async function displayed(find: Locator, input: Query, data: unknown, previous: string, remaining: Budget) {
  let cards: Locator, totalMatched: number
  const rows = new Map<string, { label: string, kind?: string }>()
  if (input.path === '/search/structured') {
    assert(Check(structuredPage, data) && data.mode === input.body.mode &&
      isDeepStrictEqual(data.criteria, input.body.criteria))
    totalMatched = data.totalMatched
    for (const hit of data.items) rows.set(hit.recordId, { label: hit.title || '未命名记录' })
    const panel = find.getByRole('region', { name: '字段查询与智能视图', exact: true })
    await panel.getByText('全库命中 ' + totalMatched + ' 条 · 独立运行 ' + data.distinctRunCount + ' 次',
      { exact: true }).waitFor(remaining())
    cards = panel.locator('li[data-record-id]:visible')
  } else {
    const page = data as LiteralPage
    const { scope, asOf, items } = page
    assert(scope.query === displayCode(input.body.query) && scope.mode === input.body.mode &&
      scope.dateFrom === (input.body.filters?.dateFrom ?? null) && scope.dateTo === (input.body.filters?.dateTo ?? null))
    assert(asOf && !previous.includes(asOf) && Array.isArray(items) && Number.isSafeInteger(page.totalMatched))
    totalMatched = page.totalMatched
    for (const hit of items) rows.set(hit.id, { label: hit.label, kind: hit.matchKind })
    await find.getByTestId('find-summary-bar').getByText('统计截止：' + asOf, { exact: true }).waitFor(remaining())
    const column = find.locator('[data-testid="find-results-column"][aria-busy="false"]')
    await column.waitFor(remaining())
    cards = column.locator('article[data-result-id]:visible')
  }

  // A trial click runs Playwright's visibility, stability, event-target and
  // enabled checks without opening the record or issuing a detail request.
  const first = cards.first().getByRole('button').first()
  if (rows.size) await first.click({ ...remaining(), trial: true })
  const visible = await cards.evaluateAll(nodes => nodes.map(node => ({
    id: node.getAttribute('data-result-id') ?? node.getAttribute('data-record-id') ?? '',
    kind: node.getAttribute('data-match-kind') ?? undefined,
    text: node.querySelector(':scope > button')?.textContent ?? '',
  })))
  const visibleIds = visible.map(row => row.id)
  const interactive = visible.length > 0 && visible.length === rows.size &&
    new Set(visibleIds).size === visible.length && visible.every(row => {
      const hit = rows.get(row.id)
      return !!hit && row.kind === hit.kind && !!hit.label && row.text.includes(hit.label)
    })
  return { visibleIds, totalMatched, interactive }
}

export function desktopSearch(restart: (signal: AbortSignal) => Promise<Page>, mark: Mark = () => {}): SearchDriver {
  let active: Page | undefined
  const started = new WeakMap<AbortSignal, number>()
  return {
    async restart(signal) {
      active = undefined
      signal.throwIfAborted()
      started.set(signal, performance.now())
      mark('restart')
      const page = await restart(signal)
      signal.throwIfAborted()
      active = page
    },
    async prepare(input, signal) {
      assert(active && !active.isClosed())
      const page = active
      const remaining = budget(signal, started.get(signal))
      const find = await findPage(page, remaining, signal, mark)
      const base = new URL(page.url()).origin + '/api/v1'
      const query = (request: Request) => request.method() === 'POST' &&
        (request.url() === base + '/search' || request.url() === base + '/search/structured')
      let early = false
      function observe(current: Request) { if (query(current)) early = true }
      page.on('request', observe)
      const setup = await prepare(find, input, remaining, mark).then(async prepared => {
        mark('ready')
        await prepared.submit.click({ ...remaining(), trial: true })
        return prepared
      }).finally(() => page.off('request', observe))
      signal.throwIfAborted()
      assert(!early)
      const { submit, body, previous } = setup
      return clockedConfirmation(async (signal, api) => {
        const remaining = budget(signal)
        assert(active === page && !page.isClosed())
        signal.throwIfAborted()
        let request: Request | undefined
        let settle!: (request?: Request) => void
        const completed = new Promise<Request | undefined>(resolve => { settle = resolve })
        function start(current: Request) {
          if (!query(current)) return
          // Multiple search requests during one confirmation invalidate the
          // stopwatch. Never take the fastest or substitute a later retry.
          api.start()
          request ??= current
        }
        function finish(current: Request) {
          if (current !== request) return
          api.end()
          settle(current)
        }
        function failed(current: Request) { if (current === request) settle() }
        function detach() {
          page.off('request', start)
          page.off('requestfinished', finish)
          page.off('requestfailed', failed)
          signal.removeEventListener('abort', detach)
          settle()
        }
        page.on('request', start)
        page.on('requestfinished', finish)
        page.on('requestfailed', failed)
        signal.addEventListener('abort', detach, { once: true })
        try {
          mark('submit')
          const [sample] = await Promise.all([completed, submit.click(remaining())])
          mark('wire')
          signal.throwIfAborted()
          assert(sample && sample.url() === base + input.path)
          const posted = sample.postDataJSON()
          assert(isDeepStrictEqual({ limit: 30, ...posted }, body))
          const response = await sample.response()
          assert(response && response.status() === 200 && response.request() === sample)
          const data: unknown = await response.json()
          signal.throwIfAborted()
          mark('display')
          const observation = await displayed(find, input, data, previous, remaining)
          signal.throwIfAborted()
          return observation
        } finally {
          detach()
        }
      })
    },
  }
}
