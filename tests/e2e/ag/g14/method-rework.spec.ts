import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as WorkflowHarnessModule from '../../../../web/src/views/workflow/harness.ts'
import type * as MethodHarnessModule from '../../../../web/src/views/method/harness.ts'

type WorkflowHarnessApi = typeof WorkflowHarnessModule
type WorkflowHarnessHandle = ReturnType<WorkflowHarnessApi['mountWorkflowViewHarness']>
type WorkflowHarnessLog = WorkflowHarnessHandle['log']

type MethodHarnessApi = typeof MethodHarnessModule
type MethodHarnessHandle = ReturnType<MethodHarnessApi['mountMethodViewHarness']>
type MethodHarnessLog = ReturnType<MethodHarnessHandle['getLog']>

type WorkflowMountOptions = {
  preset?: 'g14-branch-rework' | 'g14-compute-abort'
  workflowKey?: string
  offline?: boolean
  readOnly?: boolean
}

type MethodMountOptions = {
  preset?: 'ac18-decoys' | 'ac18-clean' | 'ac19-compute-no-samples'
  readOnly?: boolean
  offline?: boolean
  contextKey?: string
  failNextExport?: boolean
  failNextCreatePlan?: boolean
}

type HarnessWindow = Window & {
  __g14Workflow?: WorkflowHarnessHandle | undefined
  __g14Method?: MethodHarnessHandle | undefined
}

const WORKFLOW_HARNESS_PATH = '/src/views/workflow/harness.ts'
const METHOD_HARNESS_PATH = '/src/views/method/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const PRIVATE_DECOY_MARKERS = [
  'PRIVATE_USER',
  'PRIVATE_PATH',
  'PRIVATE_DISCUSSION',
  'E-018',
  'L-18',
] as const

const CONSOLE_SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\./,
  /\btoken\s*[:=]\s*\S+/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bsecret\s*[:=]\s*\S+/i,
] as const

type PageGuards = {
  apiWrites: string[]
  externalRequests: string[]
  imageRequests: string[]
  consoleMessages: string[]
  pageErrors: string[]
  assertClean: (extraSecrets?: readonly string[]) => void
}

function attachPageGuards(page: Page, expectedBaseUrl: string | undefined): PageGuards {
  const apiWrites: string[] = []
  const externalRequests: string[] = []
  const imageRequests: string[] = []
  const consoleMessages: string[] = []
  const pageErrors: string[] = []

  const allowedOrigin = expectedBaseUrl ? new URL(expectedBaseUrl).origin : null
  const allowedHost = expectedBaseUrl ? new URL(expectedBaseUrl).host : null

  page.on('request', (request) => {
    const rawUrl = request.url()
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return
    }

    const method = request.method().toUpperCase()
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') &&
      parsed.pathname.startsWith('/api/')
    ) {
      apiWrites.push(`${method} ${parsed.pathname}`)
    }

    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const isLocalOrigin =
        allowedOrigin !== null
          ? parsed.origin === allowedOrigin
          : parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
      if (!isLocalOrigin) {
        externalRequests.push(`${method} ${rawUrl}`)
      }
    } else if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      const isLocalHost =
        allowedHost !== null
          ? parsed.host === allowedHost
          : parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
      if (!isLocalHost) {
        externalRequests.push(`${method} ${rawUrl}`)
      }
    }

    if (request.resourceType() === 'image' && parsed.pathname !== '/favicon.ico') {
      imageRequests.push(`${method} ${rawUrl}`)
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
    externalRequests,
    imageRequests,
    consoleMessages,
    pageErrors,
    assertClean(extraSecrets: readonly string[] = []) {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(externalRequests, 'Expected zero external network requests').toEqual([])
      expect(
        imageRequests,
        'Expected zero image requests (including from untrusted Markdown content)',
      ).toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const pattern of CONSOLE_SECRET_PATTERNS) {
          expect(entry, `Potential secret/token leaked to console: ${entry}`).not.toMatch(pattern)
        }
        for (const secret of extraSecrets) {
          if (!secret) continue
          expect(entry, `Sensitive marker leaked to console: ${entry}`).not.toContain(secret)
        }
      }
    },
  }
}

async function unmountAllHarnesses(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__g14Workflow) {
      win.__g14Workflow.unmount()
      win.__g14Workflow = undefined
    }
    if (win.__g14Method) {
      win.__g14Method.unmount()
      win.__g14Method = undefined
    }
  })
}

async function remountWorkflowHarness(
  page: Page,
  options: WorkflowMountOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g14Workflow) {
        win.__g14Workflow.unmount()
        win.__g14Workflow = undefined
      }
      if (win.__g14Method) {
        win.__g14Method.unmount()
        win.__g14Method = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as WorkflowHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g14Workflow = mod.mountWorkflowViewHarness(freshRoot, opts)
    },
    { modulePath: WORKFLOW_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('workflow-view')).toBeVisible()
}

async function mountWorkflowHarness(
  page: Page,
  baseURL: string | undefined,
  options: WorkflowMountOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page, baseURL)
  await page.goto('/')
  await remountWorkflowHarness(page, options)
  return guards
}

async function remountMethodHarness(
  page: Page,
  options: MethodMountOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g14Workflow) {
        win.__g14Workflow.unmount()
        win.__g14Workflow = undefined
      }
      if (win.__g14Method) {
        win.__g14Method.unmount()
        win.__g14Method = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as MethodHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g14Method = mod.mountMethodViewHarness(freshRoot, opts)
    },
    { modulePath: METHOD_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('method-view-root')).toBeVisible()
}

async function mountMethodHarness(
  page: Page,
  baseURL: string | undefined,
  options: MethodMountOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page, baseURL)
  await page.goto('/')
  await remountMethodHarness(page, options)
  return guards
}

async function readWorkflowLog(page: Page): Promise<WorkflowHarnessLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g14Workflow
    if (!handle) throw new Error('Missing window.__g14Workflow handle')
    return JSON.parse(JSON.stringify(handle.log)) as WorkflowHarnessLog
  })
}

async function readMethodLog(page: Page): Promise<MethodHarnessLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g14Method
    if (!handle) throw new Error('Missing window.__g14Method handle')
    return JSON.parse(JSON.stringify(handle.getLog())) as MethodHarnessLog
  })
}

async function getStepIdsInDomOrder(page: Page): Promise<string[]> {
  return page.locator('[data-testid="workflow-steps-list"] > li[data-step-id]').evaluateAll(
    (elements) =>
      elements
        .map((el) => el.getAttribute('data-step-id'))
        .filter((id): id is string => id !== null),
  )
}

async function ensureStepControlVisible(
  page: Page,
  stepId: string,
  controlTestId: string,
): Promise<Locator> {
  const control = page.getByTestId(controlTestId)
  if (!(await control.isVisible())) {
    const editBtn = page
      .getByTestId(`workflow-step-${stepId}`)
      .getByRole('button', { name: /^编辑步骤/ })
    if (await editBtn.isVisible()) {
      await editBtn.click()
    }
  }
  await expect(control).toBeVisible()
  return control
}

async function setCheckboxState(locator: Locator, checked: boolean): Promise<void> {
  await expect(locator).toBeVisible()
  const tagName = await locator.evaluate((el) => el.tagName)
  const target = tagName === 'INPUT' ? locator : locator.locator('input[type="checkbox"]').first()
  if (checked) {
    await target.check()
    await expect(target).toBeChecked()
  } else {
    await target.uncheck()
    await expect(target).not.toBeChecked()
  }
}

async function ensureButtonNotOccludedByDialog(page: Page, button: Locator): Promise<void> {
  const openDialogs = page.locator('dialog[open]')
  if ((await openDialogs.count()) === 0) return
  const insideOpenDialog = await button.evaluate((el) => Boolean(el.closest('dialog[open]')))
  if (!insideOpenDialog) {
    await page.keyboard.press('Escape')
    await expect(openDialogs).toHaveCount(0)
  }
}

function assertNoPrivateDecoys(text: string, contextLabel: string): void {
  for (const marker of PRIVATE_DECOY_MARKERS) {
    expect(text, `Unexpected private decoy "${marker}" leaked into ${contextLabel}`).not.toContain(
      marker,
    )
  }
}

function assertNoPhysicalSamplesInPlan(plan: Record<string, unknown>): void {
  for (const arrayKey of ['samples', 'sampleIds', 'physicalSamples']) {
    if (arrayKey in plan && Array.isArray(plan[arrayKey])) {
      expect(plan[arrayKey], `Expected zero ${arrayKey} in zero-sample plan`).toHaveLength(0)
    }
  }
  if ('sampleCount' in plan && typeof plan.sampleCount === 'number') {
    expect(plan.sampleCount, 'Expected sampleCount === 0 in zero-sample plan').toBe(0)
  }
  if ('requiresSamples' in plan && typeof plan.requiresSamples === 'boolean') {
    expect(plan.requiresSamples, 'Expected requiresSamples === false in zero-sample plan').toBe(
      false,
    )
  }
  const serialized = JSON.stringify(plan)
  expect(serialized, 'Zero-sample plan must not contain physical sample ID L-18').not.toContain(
    'L-18',
  )
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(
    metrics.scrollWidth,
    `Horizontal overflow: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth} + 1`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1)
}

async function expectTouchTargetsAndInputFonts(
  page: Page,
  rootSelector: string,
  options: {
    expectInputs?: boolean
    expectSelect?: boolean
    requiredPrimaryButtonTestIds?: readonly string[]
  } = {},
): Promise<void> {
  const audit = await page.evaluate(
    ({ selector, requiredBtnIds }) => {
      const root = document.querySelector(selector)
      if (!root) {
        return {
          failures: [`Missing view root: ${selector}`],
          buttonCount: 0,
          fieldCount: 0,
          selectCount: 0,
        }
      }

      const failures: string[] = []
      let buttonCount = 0
      let fieldCount = 0
      let selectCount = 0

      const isVisible = (el: HTMLElement): boolean => {
        if (el.closest('[hidden]')) return false
        const dialogAncestor = el.closest('dialog')
        if (dialogAncestor && !dialogAncestor.open) return false
        const style = window.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }

      for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
        if (!isVisible(btn)) continue
        buttonCount += 1
        const rect = btn.getBoundingClientRect()
        if (rect.height < 43.5) {
          failures.push(
            `button "${btn.getAttribute('data-testid') ?? btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? ''}" height=${rect.height.toFixed(1)}px`,
          )
        }
      }

      for (const testId of requiredBtnIds) {
        const btn = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
        if (!btn || !isVisible(btn)) {
          failures.push(`required primary button [data-testid="${testId}"] is missing or hidden`)
          continue
        }
        const rect = btn.getBoundingClientRect()
        if (rect.height < 43.5) {
          failures.push(`primary button [data-testid="${testId}"] height=${rect.height.toFixed(1)}px`)
        }
      }

      for (const field of Array.from(
        root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), select, textarea',
        ),
      )) {
        if (!isVisible(field)) continue
        fieldCount += 1
        if (field.tagName === 'SELECT') selectCount += 1
        const rect = field.getBoundingClientRect()
        const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
        if (rect.height < 43.5) {
          failures.push(
            `field ${field.tagName}#${field.id || field.getAttribute('data-testid') || 'unnamed'} height=${rect.height.toFixed(1)}px`,
          )
        }
        if (Number.isNaN(fontSize) || fontSize < 16) {
          failures.push(
            `field ${field.tagName}#${field.id || field.getAttribute('data-testid') || 'unnamed'} fontSize=${fontSize}px`,
          )
        }
      }

      return { failures, buttonCount, fieldCount, selectCount }
    },
    {
      selector: rootSelector,
      requiredBtnIds: options.requiredPrimaryButtonTestIds ?? [],
    },
  )

  expect(audit.buttonCount).toBeGreaterThan(0)
  if (options.expectInputs) {
    expect(audit.fieldCount).toBeGreaterThan(0)
  }
  if (options.expectSelect) {
    expect(audit.selectCount).toBeGreaterThanOrEqual(1)
  }
  expect(audit.failures).toEqual([])
}

test.afterEach(async ({ page }) => {
  await unmountAllHarnesses(page).catch(() => {})
})

test.describe('G14 AC17 workflow parallel branches, convergence, cycle rejection, rework & deletion impact', () => {
  test('enforces DAG cycle rejection, non-destructive rework on aborted step, and dependent deletion impact warning', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, {
      preset: 'g14-branch-rework',
      workflowKey: 'g14-ac17-branch-rework',
    })

    // 1. Verify DAG summary surfaces parallel branches, convergence, and pinned method version
    const dagSummary = page.getByTestId('workflow-dag-summary')
    await expect(dagSummary).toBeVisible()
    const summaryText = (await dagSummary.textContent()) ?? ''
    expect(summaryText).toMatch(/并行|分支/)
    expect(summaryText).toMatch(/汇合/)
    expect(summaryText).toMatch(/v\d+|版本/)

    const initialStepIds = await getStepIdsInDomOrder(page)
    expect(initialStepIds).toEqual([
      'step-branch-a',
      'step-branch-b',
      'step-optional-qc',
      'step-converge',
      'step-aborted',
    ])
    await expect(page.getByTestId('workflow-step-step-aborted')).toContainText('已中止')
    await expect(page.getByTestId('workflow-extract-method-btn')).toBeVisible()

    // 2. Attempt to add cyclic dependency: step-branch-a depending on step-converge -> rejected with role="alert"
    const branchADepSelect = await ensureStepControlVisible(
      page,
      'step-branch-a',
      'workflow-add-dep-select-step-branch-a',
    )
    await branchADepSelect.selectOption('step-converge')
    await page.getByTestId('workflow-add-dep-btn-step-branch-a').click()

    const cycleError = page.getByTestId('workflow-cycle-error')
    await expect(cycleError).toBeVisible()
    await expect(cycleError).toHaveAttribute('role', 'alert')
    await expect(cycleError).toContainText(/环|循环/)

    // Verify cyclic edge was NOT committed and DAG remains valid
    await expect(
      page.getByTestId('workflow-remove-dep-step-branch-a-step-converge'),
    ).toHaveCount(0)
    await expect(dagSummary).toBeVisible()
    expect(await getStepIdsInDomOrder(page)).toEqual(initialStepIds)

    // 3. Rework aborted step -> NEW planned rework step with rework badge; original step-aborted stays untouched
    const reworkBtn = await ensureStepControlVisible(
      page,
      'step-aborted',
      'workflow-step-rework-btn-step-aborted',
    )
    await reworkBtn.click()

    const stepsAfterRework = await getStepIdsInDomOrder(page)
    expect(stepsAfterRework).toHaveLength(initialStepIds.length + 1)
    const reworkStepId = stepsAfterRework.find((id) => !initialStepIds.includes(id))
    expect(reworkStepId).toBeDefined()
    if (!reworkStepId) {
      throw new Error('Expected a newly created rework step ID after clicking rework button')
    }

    const originalAbortedStep = page.getByTestId('workflow-step-step-aborted')
    await expect(originalAbortedStep).toBeVisible()
    await expect(originalAbortedStep).toContainText('已中止')

    const reworkStepCard = page.getByTestId(`workflow-step-${reworkStepId}`)
    await expect(reworkStepCard).toBeVisible()
    await expect(reworkStepCard).toContainText('待执行')
    await expect(page.getByTestId(`workflow-step-rework-badge-${reworkStepId}`)).toBeVisible()

    // 4. Trigger deletion of optional step step-optional-qc -> confirmation dialog renders delete impact naming step-converge
    const convergeHeading =
      (
        await page
          .getByTestId('workflow-step-step-converge')
          .locator('h4')
          .first()
          .textContent()
      )?.trim() ?? ''

    await page
      .getByTestId('workflow-step-step-optional-qc')
      .getByRole('button', { name: /^移除步骤/ })
      .click()

    const confirmDialog = page.locator('dialog[open]')
    await expect(confirmDialog).toHaveCount(1)

    const deleteImpactList = page.getByTestId('workflow-delete-impact-list')
    await expect(deleteImpactList).toBeVisible()
    const deleteImpactText = (await deleteImpactList.textContent()) ?? ''
    expect(
      deleteImpactText.includes('step-converge') ||
        (convergeHeading.length > 0 && deleteImpactText.includes(convergeHeading)),
      `Expected workflow-delete-impact-list to name step-converge or "${convergeHeading}", got: ${deleteImpactText}`,
    ).toBe(true)

    // Cancel deletion and confirm step-optional-qc remains in DAG
    await page.keyboard.press('Escape')
    await expect(confirmDialog).toHaveCount(0)
    await expect(page.getByTestId('workflow-step-step-optional-qc')).toBeVisible()

    // Verify harness log contract fields exist and no unintended saves occurred
    const wfLog = await readWorkflowLog(page)
    expect(Array.isArray(wfLog.saves)).toBe(true)
    expect(Array.isArray(wfLog.exports)).toBe(true)
    expect(Array.isArray(wfLog.openRecords)).toBe(true)
    expect(typeof wfLog.syncRetries).toBe('number')
    expect(typeof wfLog.conflictInspections).toBe('number')
    expect(Array.isArray(wfLog.graphSaves)).toBe(true)
    expect(Array.isArray(wfLog.methodExtractions)).toBe(true)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G14 AC18 method extraction preview, decoy blocking, pure Markdown export & unexecuted new plan', () => {
  test('shows retained/cleared lists, blocks export on private decoys, warns on dependent removal, exports pure Markdown, and creates unexecuted plan with 0 counted runs', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountMethodHarness(page, baseURL, {
      preset: 'ac18-decoys',
      contextKey: 'g14-ac18-decoys',
    })

    // 1. Both retained & cleared scope lists must be clearly visible
    await expect(page.getByTestId('method-title-input')).toBeVisible()
    await expect(page.getByTestId('method-retained-list')).toBeVisible()
    await expect(page.getByTestId('method-cleared-list')).toBeVisible()

    // 2. Private decoys in handwritten text trigger method-decoy-alert and block method-export-btn
    const decoyAlert = page.getByTestId('method-decoy-alert')
    await expect(decoyAlert).toBeVisible()
    await expect(decoyAlert).toHaveAttribute('role', 'alert')

    const branchBAction = await page.getByTestId('method-action-input-step-branch-b').inputValue()
    expect(branchBAction.length).toBeGreaterThan(0)
    const allMethodInputValues = await page
      .locator('[data-testid="method-view-root"] input, [data-testid="method-view-root"] textarea')
      .evaluateAll((elements) =>
        elements
          .map((el) =>
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : '',
          )
          .join('\n'),
      )
    const initialDecoyContext = [
      branchBAction,
      allMethodInputValues,
      (await decoyAlert.textContent()) ?? '',
      (await page.getByTestId('method-view-root').textContent()) ?? '',
    ].join('\n')
    for (const marker of ['PRIVATE_USER', 'PRIVATE_PATH', 'E-018', 'L-18']) {
      expect(initialDecoyContext).toContain(marker)
    }

    const exportBtn = page.getByTestId('method-export-btn')
    await expect(exportBtn).toBeDisabled()
    expect((await readMethodLog(page)).exports).toHaveLength(0)

    // 3. Uncheck optional step step-optional-qc -> verify delete impact warns about step-converge, then re-check
    const optionalToggle = page.getByTestId('method-step-toggle-step-optional-qc')
    const convergeAction = (
      await page.getByTestId('method-action-input-step-converge').inputValue()
    ).trim()

    await setCheckboxState(optionalToggle, false)
    const stepDeleteImpact = page.getByTestId('method-step-delete-impact')
    await expect(stepDeleteImpact).toBeVisible()
    const impactText = (await stepDeleteImpact.textContent()) ?? ''
    expect(
      impactText.includes('step-converge') ||
        (convergeAction.length > 0 && impactText.includes(convergeAction)) ||
        impactText.includes('汇合') ||
        impactText.includes('比较'),
      `Expected method-step-delete-impact to warn about step-converge, got: ${impactText}`,
    ).toBe(true)

    await setCheckboxState(optionalToggle, true)

    // 4. Scrub decoys, confirm handwritten text review, opt in proposed 0 and false, and preview pure Markdown
    await page.getByTestId('method-scrub-decoys-btn').click()
    await expect(decoyAlert).not.toBeVisible()

    await setCheckboxState(page.getByTestId('method-handwritten-confirm'), true)
    await setCheckboxState(page.getByTestId('method-proposed-toggle-step-converge-0'), true)
    await setCheckboxState(page.getByTestId('method-proposed-toggle-step-converge-1'), true)

    await page.getByTestId('method-preview-md-btn').click()
    const markdownOutput = page.getByTestId('method-markdown-output')
    await expect(markdownOutput).toBeVisible()

    const renderedMd = (await markdownOutput.textContent()) ?? ''
    expect(renderedMd).toContain('未执行')
    expect(renderedMd).toContain('0')
    expect(renderedMd).toContain('false')
    assertNoPrivateDecoys(renderedMd, 'method-markdown-output')
    expect(renderedMd.toLowerCase()).not.toContain('<script')
    expect(renderedMd.toLowerCase()).not.toContain('<img')
    await expect(page.locator('img')).toHaveCount(0)

    // 5. Export pure method template -> verify exports.length === 1 with scope='method' & execution='planned'
    await ensureButtonNotOccludedByDialog(page, exportBtn)
    await expect(exportBtn).toBeEnabled()
    await exportBtn.click()

    await expect.poll(async () => (await readMethodLog(page)).exports.length).toBe(1)
    const logAfterExport = await readMethodLog(page)
    const exported = logAfterExport.exports[0]
    expect(exported).toBeDefined()
    if (!exported) {
      throw new Error('Expected exported method payload at index 0')
    }
    expect(exported.snapshot.scope).toBe('method')
    expect(exported.snapshot.execution).toBe('planned')
    assertNoPrivateDecoys(JSON.stringify(exported), 'exported method payload')

    // 6. Create unexecuted new plan -> confirm dialog -> verify createdPlans.length === 1 with execution='planned' & countedRuns=0
    const createPlanBtn = page.getByTestId('method-create-plan-btn')
    await ensureButtonNotOccludedByDialog(page, createPlanBtn)
    await expect(createPlanBtn).toBeEnabled()
    await createPlanBtn.click()

    const confirmPlanBtn = page.getByTestId('method-new-plan-dialog-confirm')
    await expect(confirmPlanBtn).toBeVisible()
    await confirmPlanBtn.click()

    await expect.poll(async () => (await readMethodLog(page)).createdPlans.length).toBe(1)
    const logAfterPlan = await readMethodLog(page)
    const createdPlan = logAfterPlan.createdPlans[0]
    expect(createdPlan).toBeDefined()
    if (!createdPlan) {
      throw new Error('Expected created plan payload at index 0')
    }
    expect(createdPlan.execution).toBe('planned')
    expect(createdPlan.countedRuns).toBe(0)
    assertNoPrivateDecoys(JSON.stringify(createdPlan), 'created plan payload')
    await expect(page.getByTestId('method-status-banner')).toBeVisible()

    await unmountAllHarnesses(page)
    guards.assertClean(['PRIVATE_USER', 'PRIVATE_PATH', 'PRIVATE_DISCUSSION'])
  })
})

test.describe('G14 AC19 computational workflow abort, rework & zero-sample method extraction', () => {
  test('preserves aborted computational run, creates planned rework step without physical samples, and creates zero-sample unexecuted plan', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, {
      preset: 'g14-compute-abort',
      workflowKey: 'g14-ac19-compute-workflow',
    })

    // 1. Computational workflow starts with step-compute-prep & aborted step-compute-run and zero physical samples
    const initialStepIds = await getStepIdsInDomOrder(page)
    expect(initialStepIds).toEqual(['step-compute-prep', 'step-compute-run'])
    await expect(page.getByTestId('workflow-step-step-compute-run')).toContainText('已中止')

    const initialWorkflowText = (await page.getByTestId('workflow-view').textContent()) ?? ''
    expect(initialWorkflowText).not.toContain('L-18')

    // 2. Click rework on step-compute-run -> original aborted run stays intact; new planned rework step is added
    const computeReworkBtn = await ensureStepControlVisible(
      page,
      'step-compute-run',
      'workflow-step-rework-btn-step-compute-run',
    )
    await computeReworkBtn.click()

    const stepsAfterRework = await getStepIdsInDomOrder(page)
    expect(stepsAfterRework).toHaveLength(initialStepIds.length + 1)
    const newComputeStepId = stepsAfterRework.find((id) => !initialStepIds.includes(id))
    expect(newComputeStepId).toBeDefined()
    if (!newComputeStepId) {
      throw new Error('Expected a newly created rework step ID for aborted computational run')
    }

    await expect(page.getByTestId('workflow-step-step-compute-run')).toBeVisible()
    await expect(page.getByTestId('workflow-step-step-compute-run')).toContainText('已中止')
    await expect(page.getByTestId(`workflow-step-${newComputeStepId}`)).toBeVisible()
    await expect(page.getByTestId(`workflow-step-${newComputeStepId}`)).toContainText('待执行')
    await expect(page.getByTestId(`workflow-step-rework-badge-${newComputeStepId}`)).toBeVisible()

    const updatedWorkflowText = (await page.getByTestId('workflow-view').textContent()) ?? ''
    expect(updatedWorkflowText).not.toContain('L-18')

    // 3. Switch cleanly to MethodView preset 'ac19-compute-no-samples' -> confirm & create zero-sample unexecuted plan
    await remountMethodHarness(page, {
      preset: 'ac19-compute-no-samples',
      contextKey: 'g14-ac19-compute-method',
    })

    await expect(page.getByTestId('method-retained-list')).toBeVisible()
    await expect(page.getByTestId('method-cleared-list')).toBeVisible()
    await expect(page.getByTestId('method-decoy-alert')).not.toBeVisible()

    const confirmHandwritten = page.getByTestId('method-handwritten-confirm')
    if (await confirmHandwritten.isVisible()) {
      await setCheckboxState(confirmHandwritten, true)
    }

    await page.getByTestId('method-preview-md-btn').click()
    const computeMd = page.getByTestId('method-markdown-output')
    await expect(computeMd).toBeVisible()
    const computeMdText = (await computeMd.textContent()) ?? ''
    expect(computeMdText).toContain('未执行')
    assertNoPrivateDecoys(computeMdText, 'ac19 compute method markdown')

    const createPlanBtn = page.getByTestId('method-create-plan-btn')
    await ensureButtonNotOccludedByDialog(page, createPlanBtn)
    await expect(createPlanBtn).toBeEnabled()
    await createPlanBtn.click()

    const confirmPlanBtn = page.getByTestId('method-new-plan-dialog-confirm')
    await expect(confirmPlanBtn).toBeVisible()
    await confirmPlanBtn.click()

    await expect.poll(async () => (await readMethodLog(page)).createdPlans.length).toBe(1)
    const methodLog = await readMethodLog(page)
    const createdPlan = methodLog.createdPlans[0]
    expect(createdPlan).toBeDefined()
    if (!createdPlan) {
      throw new Error('Expected created zero-sample computational plan at index 0')
    }
    expect(createdPlan.execution).toBe('planned')
    expect(createdPlan.countedRuns).toBe(0)
    assertNoPhysicalSamplesInPlan(createdPlan as unknown as Record<string, unknown>)

    await unmountAllHarnesses(page)
    guards.assertClean()
  })
})

test.describe('G14 responsive layout, touch targets & input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`WorkflowView (g14-branch-rework) has zero overflow, >=44px controls & >=16px inputs at ${viewport.width}x${viewport.height}`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountWorkflowHarness(page, baseURL, {
        preset: 'g14-branch-rework',
        workflowKey: `g14-resp-wf-${viewport.width}`,
        offline: true,
      })

      await expect(page.getByTestId('workflow-dag-summary')).toBeVisible()
      await expectNoHorizontalOverflow(page)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="workflow-view"]', {
        expectInputs: true,
        requiredPrimaryButtonTestIds: ['workflow-extract-method-btn'],
      })

      // Ensure step editor & dependency <select> controls are also audited at this viewport
      await ensureStepControlVisible(page, 'step-branch-a', 'workflow-add-dep-select-step-branch-a')
      await expectNoHorizontalOverflow(page)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="workflow-view"]', {
        expectInputs: true,
        expectSelect: true,
        requiredPrimaryButtonTestIds: [
          'workflow-add-dep-btn-step-branch-a',
          'workflow-extract-method-btn',
        ],
      })

      await unmountAllHarnesses(page)
      guards.assertClean()
    })

    test(`MethodView (ac18-decoys) has zero overflow, >=44px controls & >=16px inputs at ${viewport.width}x${viewport.height}`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountMethodHarness(page, baseURL, {
        preset: 'ac18-decoys',
        contextKey: `g14-resp-method-${viewport.width}`,
        offline: true,
      })

      await expect(page.getByTestId('method-retained-list')).toBeVisible()
      await expect(page.getByTestId('method-cleared-list')).toBeVisible()
      await expect(page.getByTestId('method-decoy-alert')).toHaveAttribute('role', 'alert')

      await expectNoHorizontalOverflow(page)
      await expectTouchTargetsAndInputFonts(page, '[data-testid="method-view-root"]', {
        expectInputs: true,
        requiredPrimaryButtonTestIds: [
          'method-scrub-decoys-btn',
          'method-preview-md-btn',
          'method-export-btn',
          'method-create-plan-btn',
        ],
      })

      await unmountAllHarnesses(page)
      guards.assertClean(['PRIVATE_USER', 'PRIVATE_PATH', 'PRIVATE_DISCUSSION'])
    })
  }
})
