// Windows-only replay of the ten G35 fragments. Independent from G34's
// query stopwatch: the operator starts at the blank, signed-in workbench.
import assert from 'node:assert/strict'
import { expect, type Locator, type Page } from '@playwright/test'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { searchQuery } from '../../contracts/catalog-query.ts'
import { recordDetail } from '../../contracts/records.ts'
import { structuredPage } from '../../contracts/structured-search.ts'
import { withDesktopWorkload, type DesktopWorkload } from './desktop-host.ts'
import { scoreDesktopFragments, type FragmentAttempt } from './desktop-fragment-score.ts'
import { syntheticRow, type Fixture } from './fixture.ts'
import { displayCode } from './local-workload.ts'

const scope = { surface: 'windows', mode: 'simulation', exercise: 'G35 fragments' }
// Only the global-search fields needed to bind this fixture to the page and detail read.
const fragmentPage = T.Object({
  scope: T.Object({ query: T.String(), mode: T.Literal('smart') }),
  asOf: T.String({ minLength: 1 }), totalMatched: T.Integer({ minimum: 0 }), nextCursor: T.Null(),
  items: T.Array(T.Object({
    id: recordDetail.properties.recordId, kind: T.Literal('experiment'), version: T.Literal(1),
    label: T.String(), matchKind: T.String(), runId: recordDetail.properties.runId,
    sourceRefs: recordDetail.properties.sourceRefs,
  })),
})
const box = (page: Page) => page.getByRole('searchbox', { name: '全局查找', exact: true })
const elapsed = (start: number) => Math.ceil(performance.now() - start)
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })

async function home(page: Page, reload: boolean) {
  if (reload) assert((await page.reload())?.ok())
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
  await page.locator('[data-workspace-state="workbench"] [data-capture-action="manual"]:enabled').waitFor()
  await expect(box(page)).toBeEditable()
  await expect(box(page)).toHaveValue('')
}

type Position = {
  index: number, listTop: number, listLeft: number, root: boolean,
  scrollTop: number, scrollLeft: number, top: number, left: number,
  viewportTop: number, viewportLeft: number, nearestScrollTop: number, exposed: boolean,
}

// Sample after the click's automatic scroll and at the real focus event.
// The page alone controls restoration.
function observePosition(card: Locator) {
  return card.evaluateHandle(button => {
    function measure(el: Element): Position {
      const row = el.closest('li')!
      const list = row.parentElement!
      const doc = document.scrollingElement!
      let parent: Element = list
      while (parent !== doc && (parent.scrollHeight <= parent.clientHeight ||
        !/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY))) {
        parent = parent.parentElement ?? doc
      }
      const root = parent === doc
      const rect = el.getBoundingClientRect()
      const frame = parent.getBoundingClientRect()
      const top = rect.top - (root ? 0 : frame.top + parent.clientTop)
      const left = rect.left - (root ? 0 : frame.left + parent.clientLeft)
      const css = getComputedStyle(parent)
      const upper = parseFloat(css.scrollPaddingTop) || 0
      const lower = parent.clientHeight - (parseFloat(css.scrollPaddingBottom) || 0) - rect.height
      const delta = top - Math.max(upper, Math.min(top, lower))
      const nearestScrollTop = Math.max(0, Math.min(parent.scrollHeight - parent.clientHeight, parent.scrollTop + delta))
      return {
        index: Array.from(list.children).indexOf(row), listTop: list.scrollTop, listLeft: list.scrollLeft,
        root, scrollTop: parent.scrollTop, scrollLeft: parent.scrollLeft, top, left, nearestScrollTop,
        viewportTop: rect.top, viewportLeft: rect.left,
        exposed: el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
      }
    }
    let pressed: Position | null = null
    let focused: Position | null = null
    button.addEventListener('pointerdown', () => { pressed = measure(button) }, { once: true })
    function focus(event: FocusEvent) {
      const target = event.target
      if (target instanceof Element && target.matches('li[data-record-id] > button[aria-current="true"]')) {
        focused = measure(target)
        document.removeEventListener('focusin', focus, true)
      }
    }
    document.addEventListener('focusin', focus, true)
    return { pressed: () => pressed, focused: () => focused, measure }
  })
}

const offsets = ['listTop', 'listLeft', 'scrollTop', 'scrollLeft', 'top', 'left', 'viewportTop', 'viewportLeft'] as const

function deltaPixels(before: Position, after: Position) {
  return Object.fromEntries(offsets.map(key => [key, after[key] - before[key]]))
}

function restoration(before: Position, focus: Position, after: Position) {
  if (!before.exposed || !after.exposed) return 'obscured'
  if (before.index !== after.index || before.root !== after.root) return 'changed-row-or-container'
  if (offsets.every(key => before[key] === after[key])) return 'same-position'
  // In this fixed viewport only exact restoration passes. Allow rounding
  // solely to diagnose a browser nearest-edge scroll in a failed attempt.
  const near = (a: number, b: number) => Math.abs(a - b) <= 1
  if (focus.root !== after.root || !near(after.scrollTop, focus.nearestScrollTop) ||
      !near(after.top + after.scrollTop, focus.top + focus.scrollTop)) return 'shifted'
  return near(focus.scrollTop, after.scrollTop) ? 'already-visible' : 'nearest'
}

async function question(page: Page, fixture: Fixture, index: number, signal: AbortSignal) {
  const attempt: FragmentAttempt = {
    ms: 0, actions: 0, corrections: 0, outcome: 'unavailable', recordId: null, returned: null,
  }
  const crossed = (id: string | null) => fixture.interference.some(pin => pin.recordId === id)
  const start = performance.now()
  const { fragment, record } = syntheticRow(index)
  let back: number | undefined
  let foreign = false
  const first: { status?: number, hits?: number, target?: boolean, displayed?: boolean } = {}
  let opened: Position | null = null
  let focused: Position | null = null
  let restored: Position | null = null
  let placement: ReturnType<typeof restoration> | undefined
  let step = 'input'
  // 15 s is a scoring threshold, not a substitute time for a slow opening.
  const remaining = () => {
    signal.throwIfAborted()
    const timeout = 30_000 - elapsed(back ?? start)
    if (timeout <= 0) throw new Error('TIMEOUT')
    return { timeout }
  }
  async function click(control: Locator) {
    await control.click(remaining())
    attempt.actions++
  }
  const panel = page.getByRole('region', { name: '字段查询与智能视图', exact: true })
  const keyword = panel.getByLabel('记录关键词', { exact: true })
  const chip = button(panel, '移除条件 关键词 ' + fragment)
  const card = panel.getByRole('listitem').getByRole('button', { name: new RegExp(fragment) })
  async function results(control: Locator) {
    const [reply] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' &&
        new URL(r.url()).pathname === '/api/v1/search/structured', remaining()),
      click(control),
    ])
    assert.equal(reply.status(), 200)
    const data: unknown = await reply.json()
    assert(Check(structuredPage, data))
    assert.deepEqual(data.criteria, { keyword: fragment })
    assert.equal(data.mode, 'confirmed')
    // Never open ambiguous results. Detect interference on failed searches
    // and rechecks as well as on the actual detail read.
    foreign ||= data.items.some(item => crossed(item.recordId))
    assert(!foreign)
    if (!data.totalMatched && back === undefined) attempt.outcome = 'not-found'
    assert.equal(data.totalMatched, 1)
    assert.equal(data.items.length, 1)
    await expect(chip).toBeVisible(remaining())
    await expect(card).toBeVisible(remaining())
    return data
  }

  try {
    const input = box(page)
    await input.fill(fragment, remaining())
    attempt.actions++
    step = 'global-search'
    const endpoint = new URL('/api/v1/search', page.url()).href
    const [request, response] = await Promise.all([
      page.waitForRequest(r => r.method() === 'POST' && r.url() === endpoint, remaining()),
      page.waitForResponse(r => r.request().method() === 'POST' && r.url() === endpoint, remaining()),
      input.press('Enter', remaining()).then(() => { attempt.actions++ }),
    ])
    // A later retry or the separate structured search must not mask the
    // first fragment query failing, leaking another space, or missing a hit.
    first.status = response.status()
    assert(response.request() === request && first.status === 200)
    const sent: unknown = request.postDataJSON()
    assert(Check(searchQuery, sent) && sent.query === fragment && sent.mode === 'smart' && !sent.cursor)
    assert.equal(Object.keys(sent.filters ?? {}).length, 0)
    const text = await response.text()
    const normalized = text.toLowerCase()
    foreign = fixture.interference.some(pin => normalized.includes(pin.recordId) || normalized.includes(pin.fileId))
    assert(!foreign)
    const data: unknown = JSON.parse(text)
    assert(Check(fragmentPage, data) && data.scope.query === fragment)
    first.hits = data.totalMatched
    if (data.totalMatched === 0) attempt.outcome = 'not-found'
    assert(data.totalMatched === 1 && data.items.length === 1)
    const hit = data.items[0]!
    first.target = hit.id === fixture.targets[index]!.recordId
    assert(first.target && hit.label.includes(fragment))
    step = 'global-result'
    const find = page.getByTestId('find-view')
    const query = find.getByLabel('关键词、实验编号或文件名', { exact: true })
    await expect(query).toHaveValue(fragment, remaining())
    await find.getByTestId('find-summary-bar').getByText('统计截止：' + data.asOf, { exact: true }).waitFor(remaining())
    const column = find.getByTestId('find-results-column')
    await expect(column).toHaveAttribute('aria-busy', 'false', remaining())
    const result = column.locator('article[data-result-id]')
    await expect(result).toHaveCount(1, remaining())
    const listing = result.getByRole('button').first()
    await expect(listing).toBeVisible(remaining())
    await expect(listing).toContainText(hit.label, remaining())
    const shown = await result.getAttribute('data-result-id', remaining())
    foreign ||= crossed(shown)
    first.displayed = shown === hit.id && await result.getAttribute('data-match-kind', remaining()) === hit.matchKind
    assert(first.displayed)
    step = 'keyword'
    await click(panel.getByText('设置字段、范围和样品', { exact: true }))
    await expect(keyword).toHaveValue(fragment, remaining())
    step = 'filter'
    const before = await results(button(panel, '查询全库'))
    const observer = await observePosition(card)

    // Only visible words select the card. Compare identities after clicking,
    // observing both the official read and the actual mounted detail editor.
    step = 'open'
    const [reply] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' &&
        /^\/api\/v1\/records\/[^/]+$/.test(new URL(r.url()).pathname), remaining()),
      click(card),
    ])
    opened = await observer.evaluate(probe => probe.pressed())
    assert(opened)
    assert.equal(reply.status(), 200)
    const read: unknown = await reply.json()
    assert(Check(recordDetail, read))
    foreign ||= crossed(read.recordId)
    step = 'version'
    const detail = page.getByTestId('record-detail-view')
    await expect(detail).toBeVisible(remaining())
    const actual = await detail.getAttribute('data-record-id', remaining())
    foreign ||= crossed(actual)
    assert.equal(actual, read.recordId)
    assert.equal(before.items[0]!.recordId, read.recordId)
    assert.equal(before.items[0]!.version, 1)
    assert.equal(read.version, 1)
    await expect(detail).toHaveAttribute('data-record-version', '1', remaining())
    await expect(detail.getByTestId('detail-code-badge')).toHaveText(/· v1$/, remaining())
    step = 'full-text'
    const body = detail.getByLabel('自由正文', { exact: true })
    await expect(body).toBeVisible(remaining())
    if (!await body.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return rect.top >= 0 && rect.bottom <= innerHeight
    })) {
      await body.scrollIntoViewIfNeeded(remaining())
      attempt.actions++
    }
    await expect(body).toBeInViewport(remaining())
    assert.equal(await body.inputValue(remaining()), read.body)
    // Report a real wrong opening with its observed ID, even if the text
    // differs. Never score a correct ID with an incorrect body as opened.
    const correct = actual === fixture.targets[index]!.recordId
    if (correct) {
      assert(record.body)
      assert.equal(read.body, displayCode(record.body))
      assert.equal(read.runId, hit.runId)
      assert.deepEqual(read.sourceRefs, hit.sourceRefs)
    }
    attempt.ms = elapsed(start)
    attempt.outcome = 'opened'
    attempt.recordId = actual
    step = 'identity'
    if (foreign || !correct) return { attempt, foreign }

    step = 'back'
    back = performance.now()
    attempt.returned = false
    const after = await results(button(page, '返回筛选结果'))
    step = 'restore-filter'
    assert.equal(after.includesChecked, true)
    assert.equal(after.items[0]!.recordId, actual)
    assert.equal(after.items[0]!.version, 1)
    await expect(query).toHaveValue(fragment, remaining())
    await expect(keyword).toHaveValue(fragment, remaining())
    await expect(card).toHaveAttribute('aria-current', 'true', remaining())
    assert(await card.evaluate(el => el.closest('li')?.getAttribute('data-record-id')) === actual)
    step = 'restore-focus'
    await expect(card).toBeFocused(remaining())
    step = 'restore-position'
    focused = await observer.evaluate(probe => probe.focused())
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert(await card.evaluate(el => el === document.activeElement))
    restored = await observer.evaluate(probe => probe.measure(document.activeElement!))
    await observer.dispose()
    assert(focused)
    placement = restoration(opened, focused, restored)
    assert.equal(placement, 'same-position')
    await expect(card).toBeInViewport({ ...remaining(), ratio: 0.95 })
    attempt.returned = true
    step = 'complete'
  } catch (error) {
    if (back === undefined) {
      attempt.ms = elapsed(start)
      if (signal.aborted || page.isClosed()) attempt.outcome = 'interrupted'
      else if (attempt.ms >= 30_000 || (error instanceof Error && error.name === 'TimeoutError')) {
        attempt.outcome = 'timeout'
      }
    }
  } finally {
    // The scoring tool receives synthetic IDs privately. No page text,
    // request contents, Playwright errors or identifiers go to stdout.
    console.log(JSON.stringify({ ...scope, task: index + 1, step, foreign, outcome: attempt.outcome,
      ms: attempt.ms, returnMs: back === undefined ? null : elapsed(back), returned: attempt.returned,
      actions: attempt.actions, corrections: attempt.corrections, first, opened, focused, restored, placement,
      deltaPx: opened && restored ? deltaPixels(opened, restored) : null }))
  }
  return { attempt, foreign }
}

async function exercise(work: DesktopWorkload, signal: AbortSignal) {
  assert.equal(work.fixture.size, 10)
  const attempts: FragmentAttempt[] = []
  try {
    const page = await work.restart(signal)
    for (let index = 0; index < 10; index++) {
      signal.throwIfAborted()
      await home(page, index > 0)
      const { attempt, foreign } = await question(page, work.fixture, index, signal)
      attempts.push(attempt)
      if (foreign || attempt.returned !== true || signal.aborted || page.isClosed()) break
    }
  } finally {
    await scoreDesktopFragments(attempts, work.fixture)
  }
}

async function main() {
  if (process.platform !== 'win32' || process.argv.length !== 3 || process.argv[2] !== '--exclusive-synthetic') {
    console.error('Reserve the Windows synthetic recovery slot and use --exclusive-synthetic.')
    process.exitCode = 2
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  let stage = 'host'
  try {
    await withDesktopWorkload(controller.signal, async work => {
      stage = 'exercise'
      await exercise(work, controller.signal)
      stage = 'cleanup'
    }, name => { stage = name }, true)
  } catch {
    console.error(JSON.stringify({ ...scope, stage, failure: 'incomplete' }))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) await main()
