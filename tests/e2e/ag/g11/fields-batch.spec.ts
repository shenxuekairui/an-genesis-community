import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as FieldsHarnessModule from '../../../../web/src/views/fields/harness.ts'
import type * as BatchHarnessModule from '../../../../web/src/views/batch/harness.ts'

type FieldsHarnessApi = typeof FieldsHarnessModule
type FieldsHarnessHandle = ReturnType<FieldsHarnessApi['mountFieldsViewHarness']>
type FieldsHarnessOptions = Parameters<FieldsHarnessApi['mountFieldsViewHarness']>[1]
type FieldsHarnessLog = ReturnType<FieldsHarnessHandle['getLog']>

type BatchHarnessApi = typeof BatchHarnessModule
type BatchHarnessHandle = ReturnType<BatchHarnessApi['mountBatchViewHarness']>
type BatchHarnessOptions = Parameters<BatchHarnessApi['mountBatchViewHarness']>[1]
type BatchHarnessLog = ReturnType<BatchHarnessHandle['getLog']>

type HarnessWindow = Window & {
  __g11Fields?: FieldsHarnessHandle | undefined
  __g11Batch?: BatchHarnessHandle | undefined
}

const FIELDS_HARNESS_PATH = '/src/views/fields/harness.ts'
const BATCH_HARNESS_PATH = '/src/views/batch/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640, narrow: true },
  { width: 390, height: 844, narrow: true },
  { width: 768, height: 900, narrow: false },
  { width: 1366, height: 900, narrow: false },
] as const

const AC11_COMMON_HEADERS = ['温度', '时长', '电位', '参比电极', '电解液'] as const

const AC11_COMMON_VALUES: Readonly<Record<(typeof AC11_COMMON_HEADERS)[number], string>> = {
  温度: '25 °C',
  时长: '3 h',
  电位: '-1.40 V',
  参比电极: 'Ag/AgCl',
  电解液: '苹果酸 0.1 M',
}

const AC12_SYNTHETIC_TSV = [
  '编号\t电位\t产率读数\t备注',
  'E-017\t-1.40\t0\t正常对照',
  'E-018\t−1.40\t0.00\t=SUM(A1:A3)',
  'E-019\t-1.40 V\t0\t待复核',
].join('\n')

const CONSOLE_SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\./,
  /\btoken\s*[:=]\s*\S+/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bsecret\s*[:=]\s*\S+/i,
] as const

type PageGuards = {
  apiWrites: string[]
  consoleMessages: string[]
  pageErrors: string[]
  assertClean: (secrets?: readonly string[]) => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const consoleMessages: string[] = []
  const pageErrors: string[] = []

  page.on('request', (request) => {
    const method = request.method().toUpperCase()
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') return
    const pathname = new URL(request.url()).pathname
    if (pathname.startsWith('/api/')) {
      apiWrites.push(`${method} ${pathname}`)
    }
  })

  page.on('console', (msg) => {
    consoleMessages.push(`[${msg.type()}] ${msg.text()}`)
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  return {
    apiWrites,
    consoleMessages,
    pageErrors,
    assertClean(secrets: readonly string[] = []) {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const pattern of CONSOLE_SECRET_PATTERNS) {
          expect(entry, `Potential secret/token leaked to console: ${entry}`).not.toMatch(pattern)
        }
        for (const secret of secrets) {
          if (!secret) continue
          expect(entry, `Secret marker leaked to console: ${entry}`).not.toContain(secret)
        }
      }
    },
  }
}

async function unmountAllHarnesses(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__g11Fields) {
      win.__g11Fields.unmount()
      win.__g11Fields = undefined
    }
    if (win.__g11Batch) {
      win.__g11Batch.unmount()
      win.__g11Batch = undefined
    }
  })
}

async function remountFieldsHarness(
  page: Page,
  options?: FieldsHarnessOptions,
): Promise<void> {
  await page.evaluate(
    async ({
      modulePath,
      opts,
    }: {
      modulePath: string
      opts: FieldsHarnessOptions | undefined
    }) => {
      const win = window as HarnessWindow
      if (win.__g11Fields) {
        win.__g11Fields.unmount()
        win.__g11Fields = undefined
      }
      if (win.__g11Batch) {
        win.__g11Batch.unmount()
        win.__g11Batch = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as FieldsHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g11Fields =
        opts === undefined
          ? mod.mountFieldsViewHarness(freshRoot)
          : mod.mountFieldsViewHarness(freshRoot, opts)
    },
    { modulePath: FIELDS_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('fields-view-root')).toBeVisible()
}

async function mountFieldsHarness(
  page: Page,
  options?: FieldsHarnessOptions,
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountFieldsHarness(page, options)
  return guards
}

async function remountBatchHarness(
  page: Page,
  options?: BatchHarnessOptions,
): Promise<void> {
  await page.evaluate(
    async ({
      modulePath,
      opts,
    }: {
      modulePath: string
      opts: BatchHarnessOptions | undefined
    }) => {
      const win = window as HarnessWindow
      if (win.__g11Fields) {
        win.__g11Fields.unmount()
        win.__g11Fields = undefined
      }
      if (win.__g11Batch) {
        win.__g11Batch.unmount()
        win.__g11Batch = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as BatchHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g11Batch =
        opts === undefined
          ? mod.mountBatchViewHarness(freshRoot)
          : mod.mountBatchViewHarness(freshRoot, opts)
    },
    { modulePath: BATCH_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('batch-view-root')).toBeVisible()
}

async function mountBatchHarness(
  page: Page,
  options?: BatchHarnessOptions,
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountBatchHarness(page, options)
  return guards
}

async function readFieldsLog(page: Page): Promise<FieldsHarnessLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g11Fields
    if (!handle) throw new Error('Missing window.__g11Fields handle')
    return JSON.parse(JSON.stringify(handle.getLog())) as FieldsHarnessLog
  })
}

async function readBatchLog(page: Page): Promise<BatchHarnessLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g11Batch
    if (!handle) throw new Error('Missing window.__g11Batch handle')
    return JSON.parse(JSON.stringify(handle.getLog())) as BatchHarnessLog
  })
}

async function expectNoHorizontalOverflow(page: Page, expectedWidth: number): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(
    metrics.scrollWidth,
    `Page-level horizontal overflow: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth} (viewport=${expectedWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1)
  expect(metrics.scrollWidth).toBeLessThanOrEqual(expectedWidth + 1)
}

async function expectPrimaryButtonsAndInputFonts(
  page: Page,
  rootSelector: string,
  primaryButtonTestIds: readonly string[],
): Promise<void> {
  for (const testId of primaryButtonTestIds) {
    const btn = page.getByTestId(testId)
    await expect(btn, `Expected primary button ${testId} to be visible`).toBeVisible()
    const box = await btn.boundingBox()
    expect(box, `Missing boundingBox for primary button ${testId}`).not.toBeNull()
    expect(
      box!.height,
      `Primary button ${testId} height=${box!.height.toFixed(1)}px < 44px`,
    ).toBeGreaterThanOrEqual(43.5)
  }

  const audit = await page.evaluate((selector: string) => {
    const root = document.querySelector(selector)
    if (!root) {
      return { failures: [`Missing view root: ${selector}`], fieldCount: 0 }
    }

    const failures: string[] = []
    let fieldCount = 0

    const isVisible = (el: HTMLElement): boolean => {
      if (el.closest('[hidden]')) return false
      const dialogAncestor = el.closest('dialog')
      if (dialogAncestor && !dialogAncestor.open) return false
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }

    for (const field of Array.from(
      root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), select, textarea',
      ),
    )) {
      if (!isVisible(field)) continue
      fieldCount += 1
      const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
      if (Number.isNaN(fontSize) || fontSize < 16) {
        const label =
          field.getAttribute('data-testid') ??
          field.getAttribute('aria-label') ??
          field.id ??
          field.tagName
        failures.push(`field ${label} fontSize=${fontSize}px (< 16px)`)
      }
    }

    return { failures, fieldCount }
  }, rootSelector)

  expect(audit.fieldCount, `Expected visible text inputs inside ${rootSelector}`).toBeGreaterThan(0)
  expect(audit.failures).toEqual([])
}

async function setToggleState(locator: Locator, desired: boolean): Promise<void> {
  await expect(locator).toBeVisible()
  const state = await locator.evaluate((el) => {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      return { kind: 'checkbox' as const, active: el.checked }
    }
    const pressed = el.getAttribute('aria-pressed')
    if (pressed !== null) {
      return { kind: 'aria-pressed' as const, active: pressed === 'true' }
    }
    const checked = el.getAttribute('aria-checked')
    if (checked !== null) {
      return { kind: 'aria-checked' as const, active: checked === 'true' }
    }
    return { kind: 'button' as const, active: false }
  })

  if (state.kind === 'checkbox') {
    if (desired) {
      await locator.check()
    } else {
      await locator.uncheck()
    }
    return
  }

  if (state.active !== desired) {
    await locator.click()
  }
}

async function selectRowKind(page: Page, kind: 'run' | 'sample' | 'reading'): Promise<void> {
  const target = page.getByTestId(`batch-row-kind-${kind}`)
  await expect(target).toBeVisible()
  const info = await target.evaluate((el) => ({
    tagName: el.tagName,
    type: el instanceof HTMLInputElement ? el.type : null,
  }))
  if (info.tagName === 'INPUT' && info.type === 'radio') {
    await target.check()
  } else {
    await target.click()
  }
}

async function findBatchCellColumnByHeader(
  page: Page,
  rowNumber: number,
  headerName: string,
): Promise<number | null> {
  return page.evaluate(
    ({ row, header }: { row: number; header: string }) => {
      const rowEl = document.querySelector(`[data-testid="batch-row-${row}"]`)
      if (!rowEl) return null
      const prefix = `batch-cell-input-${row}-`
      const inputs = Array.from(rowEl.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`))

      for (const el of inputs) {
        const testId = el.getAttribute('data-testid') ?? ''
        const colNum = Number.parseInt(testId.slice(prefix.length), 10)
        if (!Number.isFinite(colNum)) continue

        const attrMatch = [
          el.getAttribute('data-header'),
          el.getAttribute('aria-label'),
          el.getAttribute('name'),
          el.getAttribute('title'),
        ].some((val) => typeof val === 'string' && val.includes(header))
        if (attrMatch) return colNum

        const cell = el.closest('td, th')
        if (cell instanceof HTMLTableCellElement) {
          const table = cell.closest('table')
          const headerRow = table?.tHead?.rows[0] ?? table?.rows[0]
          const thText = headerRow?.cells[cell.cellIndex]?.textContent?.trim() ?? ''
          if (thText.includes(header)) return colNum
        }
      }

      return null
    },
    { row: rowNumber, header: headerName },
  )
}

async function pasteTableText(
  page: Page,
  text: string,
  expectedFormat: 'csv' | 'tsv' | 'markdown',
): Promise<void> {
  const pasteInput = page.getByTestId('batch-paste-input')
  await expect(pasteInput).toBeVisible()
  await pasteInput.focus()

  const handledByPasteListener = await pasteInput.evaluate((el, payload: string) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', payload)
    const evt = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    })
    el.dispatchEvent(evt)
    return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
      ? el.value === payload
      : false
  }, text)

  if (!handledByPasteListener) {
    await pasteInput.fill(text)
  }

  const formatSelect = page.getByTestId('batch-format-select')
  if ((await formatSelect.inputValue()) !== expectedFormat) {
    await formatSelect.selectOption(expectedFormat)
  }
}

function buildRepairedLineFromContext(
  rawTableText: string,
  currentRowLine: string,
  format: string,
  rowNumber: number,
): string {
  const lines = rawTableText.split(/\r?\n/)
  const headerLine = lines[0] ?? ''
  const fallbackLineIndex = format === 'markdown' ? rowNumber : rowNumber - 1
  const baseLine = currentRowLine.trim().length > 0 ? currentRowLine : (lines[fallbackLineIndex] ?? '')

  if (format === 'markdown') {
    const splitPipeCells = (line: string): string[] => {
      const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
      return trimmed.split('|').map((cell) => cell.trim())
    }
    const expectedCols = splitPipeCells(headerLine).length
    const rowCells = splitPipeCells(baseLine)
    while (rowCells.length < expectedCols) {
      rowCells.push('已补齐备注')
    }
    return `| ${rowCells.slice(0, expectedCols).join(' | ')} |`
  }

  const delimiter = format === 'tsv' ? '\t' : ','
  const expectedCols = headerLine.split(delimiter).length
  const rowCells = baseLine.split(delimiter)
  while (rowCells.length < expectedCols) {
    rowCells.push('已补齐备注')
  }
  return rowCells.slice(0, expectedCols).join(delimiter)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertCopiedPlanZeroHistoricalLeaks(rawPlan: unknown): void {
  expect(isPlainRecord(rawPlan), 'Copied plan payload must be an object').toBe(true)
  if (!isPlainRecord(rawPlan)) return

  const plan = isPlainRecord(rawPlan['payload']) ? rawPlan['payload'] : rawPlan
  let checkedInvariants = 0

  if ('execution' in plan) {
    expect(plan['execution']).toBe('planned')
    checkedInvariants += 1
  }
  if ('countedRuns' in plan) {
    expect(plan['countedRuns']).toBe(0)
    checkedInvariants += 1
  }
  if ('runId' in plan) {
    expect(plan['runId']).toBeNull()
    checkedInvariants += 1
  }
  if ('occurred' in plan) {
    const occurred = plan['occurred']
    if (occurred !== null && occurred !== undefined) {
      expect(isPlainRecord(occurred)).toBe(true)
      if (isPlainRecord(occurred)) {
        expect(occurred['localDate'] ?? null).toBeNull()
        if ('precision' in occurred) {
          expect(occurred['precision']).toBe('unknown')
        }
      }
    }
    checkedInvariants += 1
  }

  for (const actualKey of ['actualFieldValues', 'actualValues', 'actuals', 'measurements']) {
    if (!(actualKey in plan)) continue
    const val = plan[actualKey]
    if (Array.isArray(val)) {
      expect(val, `Expected ${actualKey} to be empty`).toEqual([])
    } else if (isPlainRecord(val)) {
      expect(Object.keys(val), `Expected ${actualKey} to be empty`).toEqual([])
    } else {
      expect(val == null, `Expected ${actualKey} to be null/undefined`).toBe(true)
    }
    checkedInvariants += 1
  }

  for (const sampleKey of ['sampleRefs', 'samples', 'sampleIds']) {
    if (!(sampleKey in plan)) continue
    const val = plan[sampleKey]
    if (Array.isArray(val)) {
      expect(val, `Expected ${sampleKey} to be empty`).toEqual([])
    } else {
      expect(val == null, `Expected ${sampleKey} to be null/undefined`).toBe(true)
    }
    checkedInvariants += 1
  }

  for (const attachKey of ['sourceRefs', 'attachments', 'files', 'evidenceRefs']) {
    if (!(attachKey in plan)) continue
    const val = plan[attachKey]
    if (Array.isArray(val)) {
      expect(val, `Expected ${attachKey} to be empty`).toEqual([])
    } else {
      expect(val == null, `Expected ${attachKey} to be null/undefined`).toBe(true)
    }
    checkedInvariants += 1
  }

  if ('clearedCategories' in plan && Array.isArray(plan['clearedCategories'])) {
    expect(plan['clearedCategories']).toEqual(
      expect.arrayContaining(['actual_dates', 'actual_values', 'sample_identities', 'attachments']),
    )
    checkedInvariants += 1
  }

  if ('retainedFields' in plan && Array.isArray(plan['retainedFields'])) {
    expect(plan['retainedFields'].length).toBeGreaterThan(0)
    checkedInvariants += 1
  }

  if ('proposedConditions' in plan && Array.isArray(plan['proposedConditions'])) {
    for (const cond of plan['proposedConditions']) {
      if (isPlainRecord(cond) && 'role' in cond) {
        expect(cond['role']).toBe('planned')
      }
    }
    checkedInvariants += 1
  }

  expect(
    checkedInvariants,
    'Copied plan payload must carry verifiable planned-only invariants',
  ).toBeGreaterThan(0)
}

test.describe('G11 BatchView AC11 six-group common values, single-row exception, valid-only commit, inline fix, and whole-batch undo', () => {
  test('applies 5 common values once, preserves single-row exception, distinguishes blank from explicit clear, commits valid rows, fixes row 5 inline, and undoes the batch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountBatchHarness(page, { preset: 'ac11-six-groups' })

    await expect(page.getByTestId('batch-common-panel')).toBeVisible()
    await expect(page.getByTestId('batch-table-scroll')).toBeVisible()

    for (const rowNumber of [2, 3, 4, 5, 6, 7]) {
      await expect(page.getByTestId(`batch-row-${rowNumber}`)).toBeVisible()
    }

    // Invalid row 5 (G-04 column-count error) must not be selectable before inline repair
    const row5Select = page.getByTestId('batch-row-select-5')
    await expect(row5Select).toBeDisabled()
    for (const validRow of [2, 3, 4, 6, 7]) {
      await expect(page.getByTestId(`batch-row-select-${validRow}`)).toBeEnabled()
    }

    // 1. Fill all 5 shared common values once, inspect preview summary, and apply
    for (const header of AC11_COMMON_HEADERS) {
      const commonInput = page.getByTestId(`batch-common-input-${header}`)
      await expect(commonInput).toBeVisible()
      await commonInput.fill(AC11_COMMON_VALUES[header])
    }

    const previewSummary = page.getByTestId('batch-common-preview-summary')
    await expect(previewSummary).toBeVisible()
    await expect(previewSummary).not.toHaveText('')

    await page.getByTestId('batch-common-apply-btn').click()

    const potentialCol = await findBatchCellColumnByHeader(page, 4, '电位')
    expect(potentialCol, 'Expected 电位 column in ac11-six-groups table').not.toBeNull()
    const potCol = potentialCol!

    for (const validRow of [2, 3, 4, 6, 7]) {
      await expect(page.getByTestId(`batch-cell-input-${validRow}-${potCol}`)).toHaveValue(
        '-1.40 V',
      )
    }

    for (const header of ['温度', '时长', '参比电极', '电解液'] as const) {
      const col = await findBatchCellColumnByHeader(page, 2, header)
      if (col !== null) {
        await expect(page.getByTestId(`batch-cell-input-2-${col}`)).toHaveValue(
          AC11_COMMON_VALUES[header],
        )
      }
    }

    // 2. Edit row 4 (G-03) potential directly to create a single-row exception
    const row4PotentialInput = page.getByTestId(`batch-cell-input-4-${potCol}`)
    await row4PotentialInput.fill('-1.55 V')
    await expect(row4PotentialInput).toHaveValue('-1.55 V')

    // Update common 电位 again with override-exceptions OFF -> preview & apply preserve row 4
    await setToggleState(page.getByTestId('batch-common-override-exceptions'), false)
    for (const header of AC11_COMMON_HEADERS) {
      await page.getByTestId(`batch-common-input-${header}`).fill(header === '电位' ? '-1.45 V' : '')
    }

    await expect(previewSummary).toContainText(/例外|保留|4/)
    await page.getByTestId('batch-common-apply-btn').click()

    await expect(row4PotentialInput).toHaveValue('-1.55 V')
    for (const nonExceptionRow of [2, 3, 6, 7]) {
      await expect(page.getByTestId(`batch-cell-input-${nonExceptionRow}-${potCol}`)).toHaveValue(
        '-1.45 V',
      )
    }

    // 3. Blank/whitespace common value must NOT clear existing values
    await setToggleState(page.getByTestId('batch-common-clear-电位'), false)
    for (const header of AC11_COMMON_HEADERS) {
      await page.getByTestId(`batch-common-input-${header}`).fill(header === '电位' ? '   ' : '')
    }
    const applyCommonBtn = page.getByTestId('batch-common-apply-btn')
    if (await applyCommonBtn.isEnabled()) {
      await applyCommonBtn.click()
    }

    await expect(row4PotentialInput).toHaveValue('-1.55 V')
    for (const nonExceptionRow of [2, 3, 6, 7]) {
      await expect(page.getByTestId(`batch-cell-input-${nonExceptionRow}-${potCol}`)).toHaveValue(
        '-1.45 V',
      )
    }

    // 4. Explicit clear toggle clears non-exception rows only while preserving exception row 4
    await page.getByTestId('batch-common-input-电位').fill('')
    await setToggleState(page.getByTestId('batch-common-override-exceptions'), false)
    await setToggleState(page.getByTestId('batch-common-clear-电位'), true)
    await expect(previewSummary).toContainText(/清空|例外|保留|4/)
    await applyCommonBtn.click()

    await expect(row4PotentialInput).toHaveValue('-1.55 V')
    for (const nonExceptionRow of [2, 3, 6, 7]) {
      await expect(page.getByTestId(`batch-cell-input-${nonExceptionRow}-${potCol}`)).toHaveValue(
        '',
      )
    }

    // Reset clear toggle and restore non-exception potential before commit (row 4 still -1.55 V)
    await setToggleState(page.getByTestId('batch-common-clear-电位'), false)
    await page.getByTestId('batch-common-input-电位').fill('-1.40 V')
    await applyCommonBtn.click()
    await expect(row4PotentialInput).toHaveValue('-1.55 V')
    await expect(page.getByTestId(`batch-cell-input-2-${potCol}`)).toHaveValue('-1.40 V')

    // 5. Commit 5 valid rows [2, 3, 4, 6, 7] while invalid row 5 stays disabled/skipped
    await expect(row5Select).toBeDisabled()
    for (const validRow of [2, 3, 4, 6, 7]) {
      await page.getByTestId(`batch-row-select-${validRow}`).check()
    }
    await page.getByTestId('batch-commit-btn').click()

    await expect
      .poll(async () => (await readBatchLog(page)).commits.length)
      .toBe(1)
    await expect(page.getByTestId('batch-commit-summary')).toBeVisible()

    const logAfterFirstCommit = await readBatchLog(page)
    const firstCommit = logAfterFirstCommit.commits[0]
    expect(firstCommit).toBeDefined()
    expect(firstCommit?.selectedRowNumbers).toEqual([2, 3, 4, 6, 7])
    expect(firstCommit?.expectedCounts.addedRuns).toBe(5)
    expect(firstCommit?.clientOperationId).toBeTruthy()

    // 6. Fix invalid row 5 inline and commit ONLY row 5 with a distinct clientOperationId
    await page.getByTestId('batch-fix-row-btn-5').click()
    const fixInput = page.getByTestId('batch-fix-row-input-5')
    await expect(fixInput).toBeVisible()

    const [rawTableText, currentRow5Text, currentFormat] = await Promise.all([
      page.getByTestId('batch-paste-input').inputValue(),
      fixInput.inputValue(),
      page.getByTestId('batch-format-select').inputValue(),
    ])
    const repairedRow5 = buildRepairedLineFromContext(
      rawTableText,
      currentRow5Text,
      currentFormat,
      5,
    )
    await fixInput.fill(repairedRow5)
    await page.getByTestId('batch-fix-row-apply-5').click()

    await expect(row5Select).toBeEnabled()
    for (const priorRow of [2, 3, 4, 6, 7]) {
      const box = page.getByTestId(`batch-row-select-${priorRow}`)
      if ((await box.isEnabled()) && (await box.isChecked())) {
        await box.uncheck()
      }
    }
    await row5Select.check()
    await page.getByTestId('batch-commit-btn').click()

    await expect
      .poll(async () => (await readBatchLog(page)).commits.length)
      .toBe(2)

    const logAfterSecondCommit = await readBatchLog(page)
    const secondCommit = logAfterSecondCommit.commits[1]
    expect(secondCommit).toBeDefined()
    expect(secondCommit?.selectedRowNumbers).toEqual([5])
    expect(secondCommit?.expectedCounts.addedRuns).toBe(1)
    expect(secondCommit?.clientOperationId).toBeTruthy()
    expect(secondCommit?.clientOperationId).not.toBe(firstCommit?.clientOperationId)

    // 7. Perform whole-batch undo with explicit audit reason
    await page.getByTestId('batch-undo-btn').click()
    const undoReasonInput = page.getByTestId('batch-undo-reason-input')
    await expect(undoReasonInput).toBeVisible()
    await undoReasonInput.fill('合成测试：撤销整批提交以核对补偿记录')
    await page.getByTestId('batch-undo-confirm-btn').click()

    await expect
      .poll(async () => (await readBatchLog(page)).undos.length)
      .toBe(1)

    const logAfterUndo = await readBatchLog(page)
    expect(logAfterUndo.undos).toHaveLength(1)
    expect(logAfterUndo.undos[0]?.reason).toContain('撤销整批提交')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G11 BatchView AC12 three-row multi-intent (run / sample / reading) and synthetic clipboard paste', () => {
  test('parses pasted 3-row TSV with legal negatives, explicit zero, and formula-like warning, previews all 3 intents live, and commits exact expectedCounts', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountBatchHarness(page, { preset: 'empty' })

    await pasteTableText(page, AC12_SYNTHETIC_TSV, 'tsv')

    for (const rowNumber of [2, 3, 4]) {
      await expect(page.getByTestId(`batch-row-${rowNumber}`)).toBeVisible()
      await expect(page.getByTestId(`batch-row-select-${rowNumber}`)).toBeEnabled()
    }

    // Legal negatives (-1.40, −1.40) and explicit zero ('0') are preserved verbatim
    const potentialCol = await findBatchCellColumnByHeader(page, 2, '电位')
    const yieldCol = await findBatchCellColumnByHeader(page, 2, '产率读数')
    expect(potentialCol).not.toBeNull()
    expect(yieldCol).not.toBeNull()

    await expect(page.getByTestId(`batch-cell-input-2-${potentialCol!}`)).toHaveValue('-1.40')
    await expect(page.getByTestId(`batch-cell-input-3-${potentialCol!}`)).toHaveValue('−1.40')
    await expect(page.getByTestId(`batch-cell-input-2-${yieldCol!}`)).toHaveValue('0')

    // Formula-like warning is shown without blocking row 3 selection
    await expect(page.getByTestId('batch-view-root')).toContainText(/公式|formula/i)
    await expect(page.getByTestId('batch-row-select-3')).toBeEnabled()

    // Live preview updates across all 3 row intents
    const intentSummary = page.getByTestId('batch-intent-summary')
    await expect(intentSummary).toBeVisible()

    await selectRowKind(page, 'run')
    await expect(intentSummary).toContainText('3')
    await expect(intentSummary).toContainText(/运行|run/i)

    await selectRowKind(page, 'sample')
    await expect(intentSummary).toContainText('3')
    await expect(intentSummary).toContainText(/样品|sample/i)
    await expect(intentSummary).toContainText('0')
    await expect(intentSummary).toContainText(/运行|run/i)

    await selectRowKind(page, 'reading')
    await expect(intentSummary).toContainText('1')
    await expect(intentSummary).toContainText(/运行|run/i)
    await expect(intentSummary).toContainText('3')
    await expect(intentSummary).toContainText(/读数|reading/i)

    const commitForIntent = async (kind: 'run' | 'sample' | 'reading') => {
      const row2Select = page.getByTestId('batch-row-select-2')
      const commitBtn = page.getByTestId('batch-commit-btn')
      if (await row2Select.isDisabled()) {
        await remountBatchHarness(page, { preset: 'empty' })
        await pasteTableText(page, AC12_SYNTHETIC_TSV, 'tsv')
      } else {
        for (const rowNumber of [2, 3, 4]) {
          await page.getByTestId(`batch-row-select-${rowNumber}`).check()
        }
        if (await commitBtn.isDisabled()) {
          await remountBatchHarness(page, { preset: 'empty' })
          await pasteTableText(page, AC12_SYNTHETIC_TSV, 'tsv')
        }
      }
      for (const rowNumber of [2, 3, 4]) {
        await page.getByTestId(`batch-row-select-${rowNumber}`).check()
      }
      await selectRowKind(page, kind)

      const beforeCount = (await readBatchLog(page)).commits.length
      await commitBtn.click()
      await expect
        .poll(async () => (await readBatchLog(page)).commits.length)
        .toBe(beforeCount + 1)

      const log = await readBatchLog(page)
      const latest = log.commits[log.commits.length - 1]
      expect(latest).toBeDefined()
      return latest!
    }

    // 1) run -> 3 runs, 0 samples, 0 readings
    const runCommit = await commitForIntent('run')
    expect(runCommit.expectedCounts.addedRuns).toBe(3)
    expect(runCommit.expectedCounts.addedSamples).toBe(0)
    expect(runCommit.expectedCounts.addedReadings).toBe(0)

    // 2) sample -> 3 samples + 0 runs + 0 readings
    const sampleCommit = await commitForIntent('sample')
    expect(sampleCommit.expectedCounts.addedRuns).toBe(0)
    expect(sampleCommit.expectedCounts.addedSamples).toBe(3)
    expect(sampleCommit.expectedCounts.addedReadings).toBe(0)

    // 3) reading -> 1 run + 3 readings + 0 samples
    const readingCommit = await commitForIntent('reading')
    expect(readingCommit.expectedCounts.addedRuns).toBe(1)
    expect(readingCommit.expectedCounts.addedSamples).toBe(0)
    expect(readingCommit.expectedCounts.addedReadings).toBe(3)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G11 FieldsView AC13 template version diff, same-label disambiguation, non-blocking archive hint, copy-as-plan checklist, and embedded RecordDetailView', () => {
  test('surfaces pinned v1 vs latest v2 (°C → K) diff, dual 同名异义 温度 fields, non-blocking save, auditable copy-as-plan clear checklist, and embedded RecordDetailView', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountFieldsHarness(page, { includeDetail: true })

    // 1. Pinned v1 (°C) vs latest v2 (K) template diff panel
    const diffPanel = page.getByTestId('template-diff-panel')
    await expect(diffPanel).toBeVisible()
    await expect(diffPanel).toContainText(/°C|℃/)
    await expect(diffPanel).toContainText('K')
    await expect(diffPanel).toContainText(/v?1/i)

    // 2. 同名异义 dual 温度 warning and both distinct field rows
    const sameLabelWarning = page.getByTestId('same-label-warning')
    await expect(sameLabelWarning).toBeVisible()
    await expect(sameLabelWarning).toContainText('温度')
    await expect(page.getByTestId('field-row-temp_reaction')).toBeVisible()
    await expect(page.getByTestId('field-row-temp_oven')).toBeVisible()

    // 3. Non-blocking archive completeness hint banner
    const archiveBanner = page.getByTestId('archive-completeness-banner')
    await expect(archiveBanner).toBeVisible()

    // 4. Embedded RecordDetailView section
    const embeddedDetail = page.getByTestId('embedded-detail-section')
    await expect(embeddedDetail).toBeVisible()
    await expect(embeddedDetail.getByTestId('record-detail-view')).toBeVisible()

    // 5. Save succeeds despite non-blocking archive completeness hint
    const saveBtn = page.getByTestId('save-fields-btn')
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()

    await expect
      .poll(async () => (await readFieldsLog(page)).saves.length)
      .toBe(1)

    const logAfterSave = await readFieldsLog(page)
    expect(logAfterSave.saves).toHaveLength(1)
    expect(logAfterSave.saves[0]?.templateVersion).toBe(1)
    expect(logAfterSave.saves[0]?.archiveCompleteness.isComplete).toBe(false)

    // 6. Copy-As-Plan displays auditable retained & cleared checklists and emits zero historical leaks
    await page.getByTestId('copy-as-plan-btn').click()

    const retainedList = page.getByTestId('copy-plan-retained-list')
    const clearedList = page.getByTestId('copy-plan-cleared-list')
    await expect(retainedList).toBeVisible()
    await expect(clearedList).toBeVisible()
    await expect(retainedList).not.toHaveText('')
    await expect(clearedList).not.toHaveText('')
    await expect(clearedList).toContainText(/实际|实测|结果|actual/i)
    await expect(clearedList).toContainText(/样品|sample/i)
    await expect(clearedList).toContainText(/日期|时间|date/i)
    await expect(clearedList).toContainText(/附件|文件|原件|来源|attachment/i)

    await page.getByTestId('copy-plan-confirm-btn').click()

    await expect
      .poll(async () => (await readFieldsLog(page)).copiedPlans.length)
      .toBe(1)

    const logAfterCopy = await readFieldsLog(page)
    expect(logAfterCopy.copiedPlans).toHaveLength(1)
    assertCopiedPlanZeroHistoricalLeaks(logAfterCopy.copiedPlans[0])

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G11 responsive layout, independent batch table scroll, >=44px touch targets, and >=16px input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`FieldsView meets zero-overflow, >=44px primary buttons, and >=16px input fonts at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountFieldsHarness(page, { includeDetail: true })

      await expect(page.getByTestId('template-diff-panel')).toBeVisible()
      await expect(page.getByTestId('same-label-warning')).toBeVisible()
      await expect(page.getByTestId('archive-completeness-banner')).toBeVisible()
      await expect(page.getByTestId('embedded-detail-section')).toBeVisible()

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectPrimaryButtonsAndInputFonts(page, '[data-testid="fields-view-root"]', [
        'add-temp-field-btn',
        'save-fields-btn',
        'copy-as-plan-btn',
      ])

      // Verify Copy-As-Plan dialog/checklist also maintains zero overflow and >=44px confirm button
      await page.getByTestId('copy-as-plan-btn').click()
      await expect(page.getByTestId('copy-plan-retained-list')).toBeVisible()
      await expect(page.getByTestId('copy-plan-cleared-list')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      const confirmBox = await page.getByTestId('copy-plan-confirm-btn').boundingBox()
      expect(confirmBox).not.toBeNull()
      expect(confirmBox!.height).toBeGreaterThanOrEqual(43.5)

      await unmountAllHarnesses(page)
      guards.assertClean()
    })

    test(`BatchView meets zero-overflow, independent scrollable region, >=44px primary buttons, and >=16px input fonts at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const guards = await mountBatchHarness(page, { preset: 'ac11-six-groups' })

      await expect(page.getByTestId('batch-common-panel')).toBeVisible()
      const scrollRegion = page.getByTestId('batch-table-scroll')
      await expect(scrollRegion).toBeVisible()
      await expect(scrollRegion).toHaveAttribute('tabindex', '0')
      await expect(scrollRegion).toHaveAttribute('role', 'region')

      await expectNoHorizontalOverflow(page, viewport.width)
      await expectPrimaryButtonsAndInputFonts(page, '[data-testid="batch-view-root"]', [
        'batch-common-apply-btn',
        'batch-fix-row-btn-5',
        'batch-commit-btn',
      ])

      // Keyboard focusability and independent horizontal scroll check
      await scrollRegion.focus()
      const scrollAudit = await scrollRegion.evaluate((el) => {
        const style = window.getComputedStyle(el)
        const isFocused = document.activeElement === el
        const initialScrollWidth = el.scrollWidth
        const clientWidth = el.clientWidth
        let scrolledLeft = 0
        if (initialScrollWidth > clientWidth) {
          el.scrollLeft = 80
          scrolledLeft = el.scrollLeft
          el.scrollLeft = 0
        }
        return {
          isFocused,
          overflowX: style.overflowX,
          scrollWidth: initialScrollWidth,
          clientWidth,
          scrolledLeft,
          windowScrollX: window.scrollX,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }
      })

      expect(scrollAudit.isFocused).toBe(true)
      expect(['auto', 'scroll']).toContain(scrollAudit.overflowX)
      expect(scrollAudit.windowScrollX).toBe(0)
      expect(scrollAudit.docScrollWidth).toBeLessThanOrEqual(scrollAudit.innerWidth + 1)

      if (viewport.narrow) {
        expect(
          scrollAudit.scrollWidth,
          `Expected batch-table-scroll to scroll independently on ${viewport.width}x${viewport.height}`,
        ).toBeGreaterThan(scrollAudit.clientWidth)
        expect(scrollAudit.scrolledLeft).toBeGreaterThan(0)
      } else if (scrollAudit.scrollWidth > scrollAudit.clientWidth) {
        expect(scrollAudit.scrolledLeft).toBeGreaterThan(0)
      }

      await unmountAllHarnesses(page)
      guards.assertClean()
    })
  }
})

test.describe('G11 rework regressions (0148ec6): cross-mount table rowId isolation & raw-textarea post-commit fix vs explicit new batch', () => {
  test('FieldsView preserves distinct repeating table rowIds across save + remount without clobbering edits or deletes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountFieldsHarness(page, { includeDetail: false })

    const table = page.getByTestId('field-table-scan_points')
    await expect(table.locator('tbody tr')).toHaveCount(2)

    await page.getByTestId('field-table-add-row-scan_points').click()
    await expect(table.locator('tbody tr')).toHaveCount(3)

    const row3CurrentInput = table
      .locator('tbody tr')
      .nth(2)
      .getByLabel(/极化采样点表 第 3 行 电流密度/)
    await row3CurrentInput.fill('20')

    await page.getByTestId('save-fields-btn').click()
    await expect
      .poll(async () => (await readFieldsLog(page)).saves.length)
      .toBe(1)

    const firstSave = (await readFieldsLog(page)).saves[0]
    expect(firstSave).toBeDefined()
    const savedEntries = firstSave!.fields.map((field) => ({
      fieldKey: field.fieldKey,
      fieldVersionId: field.fieldVersionId,
      version: field.version,
      value: field.value,
      blankDisposition: field.blankDisposition,
      visible: field.visible,
      compareColumn: field.compareColumn,
    }))
    const savedTableField = savedEntries.find((item) => item.fieldKey === 'scan_points')
    expect(savedTableField?.value.kind).toBe('table')
    if (savedTableField?.value.kind === 'table') {
      expect(savedTableField.value.rows).toHaveLength(3)
      expect(savedTableField.value.rows[2]?.rowId).toBe('row-scan_points-1')
    }

    // Remount with saved entries and add another row -> must receive a distinct rowId
    await remountFieldsHarness(page, {
      includeDetail: false,
      entries: savedEntries,
    })

    const remountedTable = page.getByTestId('field-table-scan_points')
    await expect(remountedTable.locator('tbody tr')).toHaveCount(3)
    const remountedRow3Input = remountedTable
      .locator('tbody tr')
      .nth(2)
      .getByLabel(/极化采样点表 第 3 行 电流密度/)
    await expect(remountedRow3Input).toHaveValue('20')

    await page.getByTestId('field-table-add-row-scan_points').click()
    await expect(remountedTable.locator('tbody tr')).toHaveCount(4)

    const row4 = remountedTable.locator('tbody tr').nth(3)
    const row4CurrentInput = row4.getByLabel(/极化采样点表 第 4 行 电流密度/)
    await row4CurrentInput.fill('30')

    // Editing row 4 must NOT clobber row 3; deleting row 4 must leave row 3 intact
    await expect(remountedRow3Input).toHaveValue('20')
    await expect(row4CurrentInput).toHaveValue('30')

    await row4.getByRole('button', { name: '删除行' }).click()
    await expect(remountedTable.locator('tbody tr')).toHaveCount(3)
    await expect(remountedRow3Input).toHaveValue('20')

    await page.getByTestId('save-fields-btn').click()
    await expect
      .poll(async () => (await readFieldsLog(page)).saves.length)
      .toBe(1)

    const secondSave = (await readFieldsLog(page)).saves[0]
    const finalTable = secondSave?.fields.find((item) => item.fieldKey === 'scan_points')
    expect(finalTable?.value.kind).toBe('table')
    if (finalTable?.value.kind === 'table') {
      const rowIds = finalTable.value.rows.map((r) => r.rowId)
      expect(new Set(rowIds).size).toBe(rowIds.length)
      expect(finalTable.value.rows).toHaveLength(3)
      expect(finalTable.value.rows[2]?.cells['current_density']).toEqual({
        kind: 'quantity',
        raw: '20',
        unit: 'mA/cm²',
      })
    }

    await unmountAllHarnesses(page)
    guards.assertClean()
  })

  test('BatchView preserves receipt/undo and committed row locks on raw-textarea repair and gates altered committed rows until explicit new batch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountBatchHarness(page, { preset: 'empty' })

    await pasteTableText(page, '组别\t时长\nA\t1\nB', 'tsv')
    await expect(page.getByTestId('batch-row-select-2')).toBeEnabled()
    await expect(page.getByTestId('batch-row-select-3')).toBeDisabled()

    // 1. Commit valid row 2 (A)
    await page.getByTestId('batch-commit-btn').click()
    await expect
      .poll(async () => (await readBatchLog(page)).commits.length)
      .toBe(1)

    const firstCommit = (await readBatchLog(page)).commits[0]
    expect(firstCommit?.selectedRowNumbers).toEqual([2])
    await expect(page.getByTestId('batch-commit-summary')).toBeVisible()
    await expect(page.getByTestId('batch-undo-btn')).toBeVisible()

    // 2. Fix invalid row 3 directly in the raw paste textarea -> receipt & undo stay, row 2 stays locked
    await page.getByTestId('batch-paste-input').fill('组别\t时长\nA\t1\nB\t2')
    await expect(page.getByTestId('batch-commit-summary')).toBeVisible()
    await expect(page.getByTestId('batch-undo-btn')).toBeVisible()
    await expect(page.getByTestId('batch-row-select-2')).toBeDisabled()
    await expect(page.getByTestId('batch-row-select-2')).not.toBeChecked()
    await expect(page.getByTestId('batch-row-select-3')).toBeEnabled()
    await expect(page.getByTestId('batch-row-select-3')).toBeChecked()

    await page.getByTestId('batch-commit-btn').click()
    await expect
      .poll(async () => (await readBatchLog(page)).commits.length)
      .toBe(2)

    const secondCommit = (await readBatchLog(page)).commits[1]
    expect(secondCommit?.selectedRowNumbers).toEqual([3])
    expect(secondCommit?.clientOperationId).not.toBe(firstCommit?.clientOperationId)

    // 3. Altering already-committed row 2 guards commit while keeping undo & explicit new-batch button >=44px
    const newBatchBtn = page.getByTestId('batch-new-batch-btn')
    await expect(newBatchBtn).toBeVisible()
    const newBatchBox = await newBatchBtn.boundingBox()
    expect(newBatchBox).not.toBeNull()
    expect(newBatchBox!.height).toBeGreaterThanOrEqual(43.5)

    await page.getByTestId('batch-paste-input').fill('组别\t时长\nA\t99\nB\t2')
    await expect(page.getByTestId('batch-new-batch-guard-banner')).toBeVisible()
    await expect(page.getByTestId('batch-undo-btn')).toBeVisible()
    await expect(page.getByTestId('batch-commit-btn')).toBeDisabled()

    await newBatchBtn.click()
    await expect(page.getByTestId('batch-new-batch-guard-banner')).toBeHidden()
    await expect(page.getByTestId('batch-commit-btn')).toBeEnabled()

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G11 REQ-B03-01: readingContinuation compatibility maintenance', () => {
  test('commits initial 2 reading rows with addedRuns=1, inline-repairs row 3 with addedRuns=0 continuation preview/payload/receipt, and resets to 1 run on 另开新批次', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountBatchHarness(page, {
      preset: 'empty',
      initialRowKind: 'reading',
      readingContinuation: true,
    })

    const tsv = '编号\t产率读数\nR-01\t10\nR-02\nR-03\t30'
    await pasteTableText(page, tsv, 'tsv')

    await expect(page.getByTestId('batch-row-select-2')).toBeEnabled()
    await expect(page.getByTestId('batch-row-select-3')).toBeDisabled()
    await expect(page.getByTestId('batch-row-select-4')).toBeEnabled()

    const intentSummary = page.getByTestId('batch-intent-summary')
    await expect(intentSummary).toContainText('1 次运行（含 2 条读数）（新增运行 1、样品 0、读数 2）')

    // 1. Commit initial 2 valid reading rows [2, 4] -> addedRuns=1, addedReadings=2
    await page.getByTestId('batch-commit-btn').click()
    await expect
      .poll(async () => (await readBatchLog(page)).commits.length)
      .toBe(1)

    const firstCommit = (await readBatchLog(page)).commits[0]
    expect(firstCommit?.selectedRowNumbers).toEqual([2, 4])
    expect(firstCommit?.rowKind).toBe('reading')
    expect(firstCommit?.expectedCounts.addedRuns).toBe(1)
    expect(firstCommit?.expectedCounts.addedReadings).toBe(2)

    await expect(page.getByTestId('batch-view-root')).toContainText(
      '延续原批次运行补交读数（0 次新增运行，仅计本次新增读数）',
    )

    // 2. Inline-repair Row 3 -> preview MUST show 0 次新增运行 and never "1 次运行"
    await page.getByTestId('batch-fix-row-btn-3').click()
    const fixInput = page.getByTestId('batch-fix-row-input-3')
    await expect(fixInput).toBeVisible()
    await fixInput.fill('R-02\t20')
    await page.getByTestId('batch-fix-row-apply-3').click()

    await expect(page.getByTestId('batch-row-select-3')).toBeEnabled()
    await expect(page.getByTestId('batch-row-select-3')).toBeChecked()
    await expect(intentSummary).toContainText(
      '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
    )
    await expect(intentSummary).not.toContainText('1 次运行')

    // 3. Commit repaired Row 3 -> addedRuns=0, addedReadings=1, receipt renders 新增运行 0
    await page.getByTestId('batch-commit-btn').click()
    await expect
      .poll(async () => (await readBatchLog(page)).commits.length)
      .toBe(2)

    const secondCommit = (await readBatchLog(page)).commits[1]
    expect(secondCommit?.selectedRowNumbers).toEqual([3])
    expect(secondCommit?.rowKind).toBe('reading')
    expect(secondCommit?.expectedCounts.addedRuns).toBe(0)
    expect(secondCommit?.expectedCounts.addedReadings).toBe(1)
    expect(secondCommit?.batchId).not.toBe(firstCommit?.batchId)
    expect(secondCommit?.clientOperationId).not.toBe(firstCommit?.clientOperationId)

    const commitSummary = page.getByTestId('batch-commit-summary')
    await expect(commitSummary).toContainText(
      '原运行补交 1 条读数（0 次新增运行）（新增运行 0、样品 0、读数 1）',
    )
    await expect(commitSummary).not.toContainText('1 次运行')

    // 4. Explicit 另开新批次 resets reading preview back to 1 次运行
    await page.getByTestId('batch-new-batch-btn').click()
    await expect(page.getByTestId('batch-view-root')).toContainText('合并为 1 次运行并附带 N 条读数')
    await expect(intentSummary).toContainText('1 次运行（含 3 条读数）（新增运行 1、样品 0、读数 3）')

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})
