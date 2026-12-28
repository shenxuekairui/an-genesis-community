import { expect, test, type Page } from '@playwright/test'
import type * as WorkflowHarnessModule from '../../../../web/src/views/workflow/harness.ts'
import type { WorkflowSnapshot } from '../../../../web/src/views/workflow/workflow-state.ts'

type WorkflowHarnessApi = typeof WorkflowHarnessModule
type WorkflowHarnessHandle = ReturnType<WorkflowHarnessApi['mountWorkflowViewHarness']>

type HarnessWindow = Window & {
  __g07Workflow?: WorkflowHarnessHandle | undefined
  __g07StepNodes?: Record<string, Element | null> | undefined
  __g07Xss?: unknown
}

const WORKFLOW_HARNESS_PATH = '/src/views/workflow/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const WORKFLOW_B_SNAPSHOT: WorkflowSnapshot = {
  scope: 'workflow',
  code: 'WF-2026-B',
  version: 3,
  title: '析氢电解液浓度对照流程',
  question: '1.0 M KOH 与 0.5 M KOH 对析氢过电位的影响差异？',
  asOf: '2026-04-16T09:00:00Z',
  distinctRunCount: 1,
  records: [
    {
      code: 'E-09',
      version: 1,
      kind: 'experiment',
      occurred: {
        localDate: '2026-04-15',
        localTime: '09:12:34',
        zone: 'Asia/Shanghai',
        precision: 'second',
      },
      execution: 'ended',
      body: '1.0 M KOH 电解液条件下的极化曲线扫描完成。',
      sections: {
        purpose: '建立 1.0 M KOH 析氢基准曲线',
      },
      evidence: [
        {
          code: 'S-09',
          version: 1,
          status: 'text',
          excerpt: '10 mA/cm² 处析氢过电位 92 mV',
        },
      ],
      events: [],
    },
  ],
  steps: [
    {
      action: '配制 1.0 M KOH 并执行极化扫描',
      state: 'done',
      records: ['E-09'],
      parameters: '1.0 M KOH · 5 mV/s',
      output: '过电位 92 mV',
    },
  ],
  gaps: [],
  todos: ['整理 EIS 阻抗谱数据'],
}

type PageGuards = {
  apiWrites: string[]
  externalRequests: string[]
  imageRequests: string[]
  pageErrors: string[]
  assertClean: () => void
}

function attachPageGuards(page: Page, expectedBaseUrl: string | undefined): PageGuards {
  const apiWrites: string[] = []
  const externalRequests: string[] = []
  const imageRequests: string[] = []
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

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  return {
    apiWrites,
    externalRequests,
    imageRequests,
    pageErrors,
    assertClean() {
      expect(apiWrites, 'Expected zero write requests to /api/*').toEqual([])
      expect(externalRequests, 'Expected zero external network requests').toEqual([])
      expect(
        imageRequests,
        'Expected zero image requests (including from untrusted Markdown content)',
      ).toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
    },
  }
}

type SerializableWorkflowMountOptions = Omit<
  WorkflowHarnessModule.MountWorkflowHarnessOptions,
  'renderProcess'
>

async function unmountWorkflowHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__g07Workflow) {
      win.__g07Workflow.unmount()
      win.__g07Workflow = undefined
    }
    win.__g07StepNodes = undefined
  })
}

async function remountWorkflowHarness(
  page: Page,
  options: SerializableWorkflowMountOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__g07Workflow) {
        win.__g07Workflow.unmount()
        win.__g07Workflow = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as WorkflowHarnessApi
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__g07Workflow = mod.mountWorkflowViewHarness(freshRoot, opts)
    },
    { modulePath: WORKFLOW_HARNESS_PATH, opts: options },
  )
  await expect(page.getByTestId('workflow-view')).toBeVisible()
  await expect(page.getByTestId('harness-status')).toBeVisible()
}

async function mountWorkflowHarness(
  page: Page,
  baseURL: string | undefined,
  options: SerializableWorkflowMountOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page, baseURL)
  await page.goto('/')
  await remountWorkflowHarness(page, options)
  return guards
}

async function readWorkflowLog(
  page: Page,
): Promise<WorkflowHarnessModule.WorkflowHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__g07Workflow
    if (!handle) throw new Error('Missing window.__g07Workflow handle')
    return JSON.parse(
      JSON.stringify(handle.log),
    ) as WorkflowHarnessModule.WorkflowHarnessEventLog
  })
}

async function setWorkflowHarnessState(
  page: Page,
  patch: Partial<SerializableWorkflowMountOptions>,
): Promise<void> {
  await page.evaluate((nextPatch) => {
    const handle = (window as HarnessWindow).__g07Workflow
    if (!handle) throw new Error('Missing window.__g07Workflow handle')
    handle.setState(nextPatch)
  }, patch)
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(width)
}

async function expectTouchTargetsAndInputFonts(
  page: Page,
  options: { expectSelect?: boolean | undefined, expectChoiceCards?: boolean | undefined } = {},
): Promise<void> {
  const audit = await page.evaluate(() => {
    const failures: string[] = []
    let buttonCount = 0
    let fieldCount = 0
    let selectCount = 0
    let choiceCardCount = 0

    const isVisible = (el: HTMLElement): boolean => {
      let cur: HTMLElement | null = el
      while (cur) {
        if (cur.hasAttribute('hidden')) return false
        const style = window.getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        cur = cur.parentElement
      }
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }

    for (const btn of Array.from(document.querySelectorAll('button'))) {
      if (!isVisible(btn)) continue
      buttonCount += 1
      const rect = btn.getBoundingClientRect()
      if (rect.height < 44) {
        failures.push(
          `button "${btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? ''}" height=${rect.height.toFixed(1)}px`,
        )
      }
    }

    for (const label of Array.from(document.querySelectorAll('label'))) {
      if (!label.querySelector('input[type="radio"], input[type="checkbox"]')) continue
      if (!isVisible(label)) continue
      choiceCardCount += 1
      const rect = label.getBoundingClientRect()
      if (rect.height < 44) {
        failures.push(
          `choice label "${label.textContent?.trim().slice(0, 24) ?? ''}" height=${rect.height.toFixed(1)}px`,
        )
      }
    }

    for (const field of Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), select, textarea',
      ),
    )) {
      if (!isVisible(field)) continue
      fieldCount += 1
      if (field.tagName === 'SELECT') selectCount += 1
      const rect = field.getBoundingClientRect()
      const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
      if (rect.height < 44) {
        failures.push(`field ${field.tagName}#${field.id} height=${rect.height.toFixed(1)}px`)
      }
      if (Number.isNaN(fontSize) || fontSize < 16) {
        failures.push(`field ${field.tagName}#${field.id} fontSize=${fontSize}px`)
      }
    }

    return { failures, buttonCount, fieldCount, selectCount, choiceCardCount }
  })

  expect(audit.buttonCount).toBeGreaterThan(0)
  expect(audit.fieldCount).toBeGreaterThan(0)
  if (options.expectSelect) {
    expect(audit.selectCount).toBeGreaterThanOrEqual(1)
  }
  if (options.expectChoiceCards) {
    expect(audit.choiceCardCount).toBeGreaterThanOrEqual(3)
  }
  expect(audit.failures).toEqual([])
}

async function getStepIdsInDomOrder(page: Page): Promise<string[]> {
  return page.locator('[data-testid="workflow-steps-list"] > li[data-step-id]').evaluateAll(
    (elements) =>
      elements
        .map((el) => el.getAttribute('data-step-id'))
        .filter((id): id is string => id !== null),
  )
}

async function getActiveFocusInfo(page: Page): Promise<{
  tagName: string
  isBody: boolean
  isConnected: boolean
  ariaLabel: string | null
  text: string
  stepId: string | null
  disabled: boolean
}> {
  return page.evaluate(() => {
    const el = document.activeElement
    if (!el) {
      return {
        tagName: '',
        isBody: true,
        isConnected: false,
        ariaLabel: null,
        text: '',
        stepId: null,
        disabled: false,
      }
    }
    const stepAncestor = el.closest('[data-step-id]')
    return {
      tagName: el.tagName,
      isBody: el === document.body || el === document.documentElement,
      isConnected: el.isConnected,
      ariaLabel: el.getAttribute('aria-label'),
      text: el.textContent?.trim() ?? '',
      stepId: stepAncestor?.getAttribute('data-step-id') ?? null,
      disabled: el instanceof HTMLButtonElement || el instanceof HTMLInputElement ? el.disabled : false,
    }
  })
}

test.describe('G07 responsive layout, touch targets, and 16px input typography across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`renders WorkflowView with zero horizontal overflow, >=44px controls, and >=16px inputs at ${viewport.width}x${viewport.height}`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountWorkflowHarness(page, baseURL, {
        workflowKey: `wf-resp-${viewport.width}`,
        offline: true,
      })

      await expect(
        page.getByRole('heading', { level: 2, name: '工作流编排与过程时间线' }),
      ).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page)

      // Expand Step 1 editor so <select>, step inputs, and checkbox choice cards are audited too
      const step1 = page.getByTestId('workflow-step-step-1')
      await step1.getByRole('button', { name: /^编辑步骤 1/ }).click()
      await expect(step1.getByLabel('步骤状态')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, {
        expectSelect: true,
        expectChoiceCards: true,
      })

      // Open real Markdown preview dialog and confirm zero overflow + >=44px controls inside dialog
      await page.getByRole('button', { name: '预览过程 Markdown', exact: true }).click()
      await expect(page.locator('dialog[open]')).toHaveCount(1)
      await expect(page.getByTestId('markdown-preview-pre')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)
      await expectTouchTargetsAndInputFonts(page, {
        expectSelect: true,
        expectChoiceCards: true,
      })
      await page.keyboard.press('Escape')
      await expect(page.locator('dialog[open]')).toHaveCount(0)

      await unmountWorkflowHarness(page)
      guards.assertClean()
    })
  }
})

test.describe('G07 keyboard step reordering preserving DOM identity, boundary focus, real occurred dates & deduplicated run count', () => {
  test('reorders steps via Enter/Space without altering occurred dates or distinctRunCount and saves exact reordered snapshot', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, {
      workflowKey: 'wf-reorder',
    })

    // Record real occurred date strings and deduplicated run count before reorder
    const occurredBefore = {
      'E-01': (await page.getByTestId('workflow-record-occurred-E-01').textContent()) ?? '',
      'E-02': (await page.getByTestId('workflow-record-occurred-E-02').textContent()) ?? '',
      'D-03': (await page.getByTestId('workflow-record-occurred-D-03').textContent()) ?? '',
    }
    const chipDateBeforeE01 =
      (await page.getByTestId('step-step-1-record-E-01').textContent()) ?? ''
    const chipDateBeforeE02 =
      (await page.getByTestId('step-step-2-record-E-02').textContent()) ?? ''
    const chipDateBeforeD03 =
      (await page.getByTestId('step-step-3-record-D-03').textContent()) ?? ''

    await expect(page.getByTestId('workflow-run-count-value')).toHaveText('2')
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1', 'step-2', 'step-3'])

    // Capture exact DOM <li> nodes to verify DOM identity is preserved across moves
    await page.evaluate(() => {
      const win = window as HarnessWindow
      win.__g07StepNodes = {
        'step-1': document.querySelector('[data-step-id="step-1"]'),
        'step-2': document.querySelector('[data-step-id="step-2"]'),
        'step-3': document.querySelector('[data-step-id="step-3"]'),
      }
    })

    // Verify boundary disabled state before moving
    await expect(
      page.getByTestId('workflow-step-step-1').getByRole('button', { name: /^上移步骤/ }),
    ).toBeDisabled()
    await expect(
      page.getByTestId('workflow-step-step-3').getByRole('button', { name: /^下移步骤/ }),
    ).toBeDisabled()

    // Reorder Step 2 UP via keyboard Enter -> moves to top boundary (index 0)
    const step2UpBtn = page
      .getByTestId('workflow-step-step-2')
      .getByRole('button', { name: /^上移步骤/ })
    await step2UpBtn.focus()
    await expect(step2UpBtn).toBeFocused()
    await page.keyboard.press('Enter')

    expect(await getStepIdsInDomOrder(page)).toEqual(['step-2', 'step-1', 'step-3'])

    // Verify DOM <li> node identity is 100% preserved
    const domIdentityPreservedAfterUp = await page.evaluate(() => {
      const saved = (window as HarnessWindow).__g07StepNodes
      if (!saved) return false
      return (
        document.querySelector('[data-step-id="step-1"]') === saved['step-1'] &&
        document.querySelector('[data-step-id="step-2"]') === saved['step-2'] &&
        document.querySelector('[data-step-id="step-3"]') === saved['step-3']
      )
    })
    expect(domIdentityPreservedAfterUp).toBe(true)

    // Single role="status" announcement inside WorkflowView
    const statusLiveRegions = page.getByTestId('workflow-view').locator('[role="status"]')
    await expect(statusLiveRegions).toHaveCount(1)
    await expect(statusLiveRegions.first()).toContainText('移至第 1 步')
    await expect(statusLiveRegions.first()).toContainText('真实发生日期与去重独立运行数未变')

    // Top-boundary focus: step-2 Up is now disabled, so focus moves cleanly to step-2 Down button
    const focusAtTop = await getActiveFocusInfo(page)
    expect(focusAtTop.isBody).toBe(false)
    expect(focusAtTop.isConnected).toBe(true)
    expect(focusAtTop.tagName).toBe('BUTTON')
    expect(focusAtTop.disabled).toBe(false)
    expect(focusAtTop.stepId).toBe('step-2')
    expect(focusAtTop.text).toBe('下移')

    // Reorder step-2 DOWN twice via Space to verify Space activation + bottom-boundary focus
    await page.keyboard.press('Space')
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1', 'step-2', 'step-3'])
    const focusMid = await getActiveFocusInfo(page)
    expect(focusMid.isBody).toBe(false)
    expect(focusMid.stepId).toBe('step-2')
    expect(focusMid.text).toBe('下移')

    await page.keyboard.press('Space')
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1', 'step-3', 'step-2'])
    const focusAtBottom = await getActiveFocusInfo(page)
    expect(focusAtBottom.isBody).toBe(false)
    expect(focusAtBottom.isConnected).toBe(true)
    expect(focusAtBottom.disabled).toBe(false)
    expect(focusAtBottom.stepId).toBe('step-2')
    expect(focusAtBottom.text).toBe('上移')

    // Move step-2 back to index 0 via Enter twice (now focused on step-2 Up button)
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-2', 'step-1', 'step-3'])

    const focusFinalTop = await getActiveFocusInfo(page)
    expect(focusFinalTop.isBody).toBe(false)
    expect(focusFinalTop.stepId).toBe('step-2')
    expect(focusFinalTop.text).toBe('下移')

    // Verify DOM identity STILL preserved across all keyboard moves
    const domIdentityPreservedFinal = await page.evaluate(() => {
      const saved = (window as HarnessWindow).__g07StepNodes
      if (!saved) return false
      return (
        document.querySelector('[data-step-id="step-1"]') === saved['step-1'] &&
        document.querySelector('[data-step-id="step-2"]') === saved['step-2'] &&
        document.querySelector('[data-step-id="step-3"]') === saved['step-3']
      )
    })
    expect(domIdentityPreservedFinal).toBe(true)

    // Real occurred dates of every record and chip are 100% UNCHANGED; distinctRunCount stays 2
    await expect(page.getByTestId('workflow-record-occurred-E-01')).toHaveText(
      occurredBefore['E-01'],
    )
    await expect(page.getByTestId('workflow-record-occurred-E-02')).toHaveText(
      occurredBefore['E-02'],
    )
    await expect(page.getByTestId('workflow-record-occurred-D-03')).toHaveText(
      occurredBefore['D-03'],
    )
    await expect(page.getByTestId('step-step-1-record-E-01')).toHaveText(chipDateBeforeE01)
    await expect(page.getByTestId('step-step-2-record-E-02')).toHaveText(chipDateBeforeE02)
    await expect(page.getByTestId('step-step-3-record-D-03')).toHaveText(chipDateBeforeD03)
    await expect(page.getByTestId('workflow-run-count-value')).toHaveText('2')
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('有未保存修改')

    // Save workflow and verify saved snapshot payload
    await page.getByRole('button', { name: '保存工作流', exact: true }).click()
    await expect(page.getByTestId('workflow-code-badge')).toHaveText('WF-2026-04 · v2')
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('与当前已保存版本一致')

    // Confirm real renderProcess Markdown reflects the reordered step order and unchanged run count
    await page.getByRole('button', { name: '预览过程 Markdown', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    const reorderedMd = (await page.getByTestId('markdown-preview-pre').textContent()) ?? ''
    const mdStep1 = reorderedMd.indexOf('### 步骤 1：提高煅烧温度至 600 ℃ 进行对照实验')
    const mdStep2 = reorderedMd.indexOf('### 步骤 2：制备 500 ℃ 基准样品并执行 −1.40 V 预活化')
    const mdStep3 = reorderedMd.indexOf('### 步骤 3：结合 500 ℃ 跨午夜复测与组会讨论确定下一梯度')
    expect(mdStep1).toBeGreaterThan(-1)
    expect(mdStep2).toBeGreaterThan(mdStep1)
    expect(mdStep3).toBeGreaterThan(mdStep2)
    expect(reorderedMd).toContain('- **去重独立运行数**：2（按原运行去重')
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    const log = await readWorkflowLog(page)
    expect(log.saves).toHaveLength(1)
    const saved = log.saves[0]!
    expect(saved.distinctRunCount).toBe(2)
    expect(saved.steps.map((step) => step.action)).toEqual([
      '提高煅烧温度至 600 ℃ 进行对照实验',
      '制备 500 ℃ 基准样品并执行 −1.40 V 预活化',
      '结合 500 ℃ 跨午夜复测与组会讨论确定下一梯度',
    ])
    expect(saved.records.map((record) => ({ code: record.code, occurred: record.occurred }))).toEqual(
      [
        {
          code: 'E-01',
          occurred: {
            localDate: '2026-04-12',
            localTime: '22:15',
            zone: 'Asia/Shanghai',
            precision: 'minute',
          },
        },
        {
          code: 'E-02',
          occurred: {
            localDate: '2026-04-13',
            precision: 'day',
          },
        },
        {
          code: 'D-03',
          occurred: {
            localDate: null,
            precision: 'unknown',
          },
        },
      ],
    )

    await unmountWorkflowHarness(page)
    guards.assertClean()
  })
})

test.describe('G07 repeated record reference, step editing, Dialog-confirmed removal & unreferenced record blocking', () => {
  test('allows multi-step record reuse without inflating distinctRunCount, confirms removal via Dialog, and blocks save/preview on unreferenced records', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 768, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, {
      workflowKey: 'wf-steps-crud',
    })

    // Initially E-01 is referenced in Steps 1 & 3 (2 steps) and distinctRunCount is 2
    await expect(page.getByTestId('workflow-record-E-01')).toContainText('已被 2 个步骤引用')
    await expect(page.getByTestId('workflow-run-count-value')).toHaveText('2')

    // Open Step 2 editor and add E-01 -> E-01 referenced in 3 steps, distinctRunCount stays 2
    const step2 = page.getByTestId('workflow-step-step-2')
    await step2.getByRole('button', { name: /^编辑步骤 2/ }).click()
    await expect(step2.getByRole('button', { name: /^收起编辑步骤 2/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    )

    const step2E01Checkbox = step2.getByRole('checkbox', { name: /E-01 v2/ })
    await expect(step2E01Checkbox).not.toBeChecked()
    await step2E01Checkbox.check()
    await expect(step2E01Checkbox).toBeChecked()
    await expect(page.getByTestId('step-step-2-record-E-01')).toBeVisible()
    await expect(page.getByTestId('workflow-record-E-01')).toContainText('已被 3 个步骤引用')
    await expect(page.getByTestId('workflow-run-count-value')).toHaveText('2')

    // Add a new step (step-4) and edit action / state / reason
    await page.getByRole('button', { name: '新增步骤', exact: true }).click()
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1', 'step-2', 'step-3', 'step-4'])

    const step4 = page.getByTestId('workflow-step-step-4')
    const step4ActionInput = step4.getByLabel('步骤动作（必填）')
    await expect(step4ActionInput).toBeFocused()
    await step4ActionInput.fill('补充 550 ℃ 中间梯度对比测试')
    await step4.getByLabel('步骤状态').selectOption('skipped')
    await step4.getByLabel('原因').fill('等待管式炉排期与 BET 样品制备完成')

    await expect(step4).toContainText('补充 550 ℃ 中间梯度对比测试')
    await expect(step4).toContainText('已跳过')
    await expect(step4).toContainText('等待管式炉排期与 BET 样品制备完成')

    // Attempt to remove Step 2 (sole reference to E-02) -> Dialog warns about E-02; Escape cancels and restores focus
    const step2RemoveBtn = step2.getByRole('button', { name: /^移除步骤 2/ })
    await step2RemoveBtn.click()

    const dialog = page.locator('dialog[open]')
    await expect(dialog).toHaveCount(1)
    await expect(dialog.getByRole('heading', { level: 2, name: '确认移除步骤' })).toBeVisible()
    await expect(page.getByTestId('remove-step-unreferenced-warning')).toBeVisible()
    await expect(page.getByTestId('remove-step-unreferenced-warning')).toContainText('E-02')
    await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1', 'step-2', 'step-3', 'step-4'])
    await expect(step2RemoveBtn).toBeFocused()

    // Confirm removal of newly added Step 4 -> no unreferenced warning, clean focus handoff (never document.body)
    await step4.getByRole('button', { name: /^移除步骤 4/ }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    await expect(page.getByTestId('remove-step-unreferenced-warning')).toHaveCount(0)
    await page.locator('dialog[open]').getByRole('button', { name: '确认移除', exact: true }).click()

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1', 'step-2', 'step-3'])
    await expect(page.getByTestId('workflow-live-status')).toContainText('已移除步骤')

    const focusAfterRemove = await getActiveFocusInfo(page)
    expect(focusAfterRemove.isBody).toBe(false)
    expect(focusAfterRemove.isConnected).toBe(true)
    expect(focusAfterRemove.tagName).toBe('BUTTON')
    expect(focusAfterRemove.stepId).toBe('step-3')

    // Uncheck E-02 in Step 2 so E-02 becomes unreferenced -> BOTH Save and Preview block with role="alert" naming E-02
    const step2E02Checkbox = step2.getByRole('checkbox', { name: /E-02 v1/ })
    await expect(step2E02Checkbox).toBeChecked()
    await step2E02Checkbox.uncheck()
    await expect(page.getByTestId('workflow-record-E-02')).toContainText('尚未被步骤引用')
    await expect(page.getByTestId('workflow-unreferenced-hint')).toContainText('E-02')

    // 1) 保存工作流 blocks with role="alert"
    await page.getByRole('button', { name: '保存工作流', exact: true }).click()
    const validationAlert = page.getByTestId('workflow-validation-alert')
    await expect(validationAlert).toBeVisible()
    await expect(validationAlert).toHaveAttribute('role', 'alert')
    await expect(validationAlert).toContainText(
      '记录 E-02 尚未被任何步骤引用，请先在至少一个步骤中关联它再保存或导出',
    )
    expect((await readWorkflowLog(page)).saves).toHaveLength(0)

    // 2) 预览过程 Markdown ALSO blocks with role="alert" and does NOT open dialog
    await page.getByRole('button', { name: '预览过程 Markdown', exact: true }).click()
    await expect(validationAlert).toBeVisible()
    await expect(validationAlert).toHaveAttribute('role', 'alert')
    await expect(validationAlert).toContainText('E-02')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    expect((await readWorkflowLog(page)).exports).toHaveLength(0)

    // Re-check E-02 -> unreferenced warning clears and save succeeds with E-01 in 3 steps & distinctRunCount=2
    await step2E02Checkbox.check()
    await expect(page.getByTestId('workflow-unreferenced-hint')).toHaveCount(0)
    await page.getByRole('button', { name: '保存工作流', exact: true }).click()

    const log = await readWorkflowLog(page)
    expect(log.saves).toHaveLength(1)
    expect(log.saves[0]!.distinctRunCount).toBe(2)
    expect(log.saves[0]!.steps[1]!.records).toEqual(['E-01', 'E-02'])

    await unmountWorkflowHarness(page)
    guards.assertClean()
  })
})

test.describe('G07 missing date honesty, special characters, evidence statuses & real renderProcess offline Markdown export', () => {
  test('renders honest metadata, safely escapes special chars & untrusted Markdown, and exports workflow & single-record Markdown offline', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, {
      workflowKey: 'wf-export',
      methodLabel: null,
      offline: true,
    })

    // 1) Unknown date honesty (D-03 precision='unknown', no fabricated YYYY-MM-DD) & day precision (E-02, no fabricated HH:MM)
    const d03Occurred = page.getByTestId('workflow-record-occurred-D-03')
    await expect(d03Occurred).toContainText('日期未记录（未知）')
    const d03OccurredText = (await d03Occurred.textContent()) ?? ''
    expect(d03OccurredText).not.toMatch(/\d{4}-\d{2}-\d{2}/)

    const e02OccurredText =
      (await page.getByTestId('workflow-record-occurred-E-02').textContent()) ?? ''
    expect(e02OccurredText).toContain('2026-04-13（仅精确到日）')
    expect(e02OccurredText).not.toMatch(/\d{2}:\d{2}/)

    // 2) No-method-template badge & offline availability notice
    await expect(page.getByTestId('workflow-method-badge')).toContainText('无关联方法模板')
    await expect(page.getByTestId('workflow-offline-badge')).toBeVisible()
    await expect(page.getByTestId('workflow-offline-banner')).toBeVisible()

    // 3) Special characters (|, <标签>, −1.40 V) render safely as plain text with zero <标签> DOM element
    await expect(page.getByLabel('工作流标题')).toHaveValue(
      'Ni-Fe 催化剂析氧活性筛选 | <标签> 批次',
    )
    await expect(page.getByLabel('研究问题')).toHaveValue(/−1\.40 V.*<标签>/)
    await expect(page.getByTestId('workflow-record-E-01')).toContainText('|')
    await expect(page.getByTestId('workflow-record-E-01')).toContainText('<标签>')
    await expect(page.getByTestId('workflow-record-E-01')).toContainText('−1.40 V')

    const domSafetyCheck = await page.evaluate(() => {
      const allTags = Array.from(document.querySelectorAll('*')).map((el) =>
        el.tagName.toLowerCase(),
      )
      return {
        hasLabelTagElement: allTags.includes('标签'),
        imageCount: document.querySelectorAll('img').length,
      }
    })
    expect(domSafetyCheck.hasLabelTagElement).toBe(false)
    expect(domSafetyCheck.imageCount).toBe(0)

    // 4) Honest evidence badges distinguish text / external / unselected / missing with ZERO 已随附 / 已打包
    const recordsSection = page.getByTestId('workflow-records-list')
    await expect(recordsSection).toContainText('文字摘录')
    await expect(recordsSection).toContainText('仅外部位置引用（未随附）')
    await expect(recordsSection).toContainText('未选择随附')
    await expect(recordsSection).toContainText('原件缺失')

    const renderedPageText = await page.getByTestId('workflow-view').innerText()
    expect(renderedPageText).not.toContain('已随附')
    expect(renderedPageText).not.toContain('已打包')

    // 5) Open 预览过程 Markdown (scope: 'workflow') powered by real modules/render/markdown renderProcess
    const previewWorkflowBtn = page.getByRole('button', {
      name: '预览过程 Markdown',
      exact: true,
    })
    await previewWorkflowBtn.click()

    const previewDialog = page.locator('dialog[open]')
    await expect(previewDialog).toHaveCount(1)
    await expect(
      previewDialog.getByRole('heading', { level: 2, name: '工作流过程 Markdown 预览' }),
    ).toBeVisible()
    await expect(previewDialog).not.toContainText('未注入 Markdown 排版器')

    const workflowMd = (await page.getByTestId('markdown-preview-pre').textContent()) ?? ''
    expect(workflowMd).toContain('# Ni-Fe 催化剂析氧活性筛选 \\| &lt;标签&gt; 批次')
    expect(workflowMd).toContain('&lt;标签&gt;')
    expect(workflowMd).toContain('\\|')
    expect(workflowMd).toContain('−1.40 V')
    expect(workflowMd).toContain('去重独立运行数')
    expect(workflowMd).toContain('2（按原运行去重')
    expect(workflowMd).toContain('日期待补（精度：未知，未推断发生日）')
    expect(workflowMd).toContain('文字摘录（仅文本，不含原件二进制）')
    expect(workflowMd).toContain('仅外部位置引用（未随附原件字节，需在原设备核对）')
    expect(workflowMd).toContain('未选择随附（本次导出未包含原件字节）')
    expect(workflowMd).toContain('原件缺失（未能读取，待核对补齐）')
    expect(workflowMd).toContain('## 缺口与未决事项')
    expect(workflowMd).toContain('- E-02 的 XRD 与 BET 数据尚未回填')
    expect(workflowMd).toContain('## 待办事项')
    expect(workflowMd).toContain('- [ ] 补充 550 ℃ 中间温度对照实验并沿用 −1.40 V 预活化流程')

    // Verify exact current step order inside rendered Markdown
    const step1Pos = workflowMd.indexOf('### 步骤 1：制备 500 ℃ 基准样品并执行 −1.40 V 预活化')
    const step2Pos = workflowMd.indexOf('### 步骤 2：提高煅烧温度至 600 ℃ 进行对照实验')
    const step3Pos = workflowMd.indexOf('### 步骤 3：结合 500 ℃ 跨午夜复测与组会讨论确定下一梯度')
    expect(step1Pos).toBeGreaterThan(-1)
    expect(step2Pos).toBeGreaterThan(step1Pos)
    expect(step3Pos).toBeGreaterThan(step2Pos)

    // Verify ZERO unescaped <标签>, ZERO unescaped ![ external images, ZERO 已随附 / 已打包
    expect(workflowMd).not.toContain('<标签>')
    expect(workflowMd).not.toContain('![')
    expect(workflowMd).not.toContain('已随附')
    expect(workflowMd).not.toContain('已打包')

    // Verify D-03's section in Markdown does not fabricate a YYYY-MM-DD date
    const d03MdStart = workflowMd.indexOf('### D-03（v1）')
    const gapsMdStart = workflowMd.indexOf('## 缺口与未决事项')
    expect(d03MdStart).toBeGreaterThan(-1)
    expect(gapsMdStart).toBeGreaterThan(d03MdStart)
    const d03SectionMd = workflowMd.slice(d03MdStart, gapsMdStart)
    expect(d03SectionMd).toContain('日期待补')
    expect(d03SectionMd).not.toMatch(/\d{4}-\d{2}-\d{2}/)

    // Export workflow Markdown and verify logged payload
    await previewDialog.getByRole('button', { name: '导出 Markdown', exact: true }).click()
    const logAfterWorkflowExport = await readWorkflowLog(page)
    expect(logAfterWorkflowExport.exports).toHaveLength(1)
    expect(logAfterWorkflowExport.exports[0]!.scope).toBe('workflow')
    expect(logAfterWorkflowExport.exports[0]!.snapshot.scope).toBe('workflow')
    expect(logAfterWorkflowExport.exports[0]!.snapshot.distinctRunCount).toBe(2)
    expect(logAfterWorkflowExport.exports[0]!.markdown).toBe(workflowMd)

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(previewWorkflowBtn).toBeFocused()

    // 6) Untrusted Markdown image & raw HTML injection via gap input -> escaped, zero <img>, zero external requests
    const untrustedPayload =
      '![外链探针](https://untrusted.example.invalid/probe.png) <img src="https://untrusted.example.invalid/x.png" onerror="window.__g07Xss=1">'
    const newGapInput = page.getByLabel('新增缺口或未决事项', { exact: true })
    await newGapInput.fill(untrustedPayload)
    await newGapInput.press('Enter')

    await previewWorkflowBtn.click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    const mdWithUntrusted = (await page.getByTestId('markdown-preview-pre').textContent()) ?? ''
    expect(mdWithUntrusted).toContain('\\!\\[外链探针\\]\\(https\\://untrusted.example.invalid/probe.png\\)')
    expect(mdWithUntrusted).toContain('&lt;img src="https\\://untrusted.example.invalid/x.png"')
    expect(mdWithUntrusted).not.toContain('![')
    expect(mdWithUntrusted).not.toContain('<img')
    const untrustedDomState = await page.evaluate(() => ({
      imgCount: document.querySelectorAll('img').length,
      xssValue: (window as HarnessWindow).__g07Xss,
    }))
    expect(untrustedDomState.imgCount).toBe(0)
    expect(untrustedDomState.xssValue).toBeUndefined()

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)

    // 7) Single-record Markdown export for E-01 (distinctRunCount: 1)
    const exportE01Btn = page.getByRole('button', {
      name: '导出单条 Markdown（E-01）',
      exact: true,
    })
    await exportE01Btn.click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    await expect(
      page
        .locator('dialog[open]')
        .getByRole('heading', { level: 2, name: '单条记录 Markdown 预览（E-01 v2）' }),
    ).toBeVisible()

    const e01Md = (await page.getByTestId('markdown-preview-pre').textContent()) ?? ''
    expect(e01Md).toContain('- **导出范围**：单条记录过程快照')
    expect(e01Md).toContain('- **记录编号**：E-01（固定版本 v2）')
    expect(e01Md).toContain('- **去重独立运行数**：1（按原运行去重）')
    expect(e01Md).toContain('&lt;标签&gt;')
    expect(e01Md).toContain('\\|')
    expect(e01Md).toContain('−1.40 V')
    expect(e01Md).toContain('仅外部位置引用（未随附原件字节，需在原设备核对）')
    expect(e01Md).toContain('未选择随附（本次导出未包含原件字节）')
    expect(e01Md).toContain('原件缺失（未能读取，待核对补齐）')
    expect(e01Md).not.toContain('<标签>')
    expect(e01Md).not.toContain('![')
    expect(e01Md).not.toContain('已随附')
    expect(e01Md).not.toContain('已打包')

    await page.locator('dialog[open]').getByRole('button', { name: '导出 Markdown', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(exportE01Btn).toBeFocused()

    // 8) Single-record Markdown export for D-03 (distinctRunCount: 0, unknown occurred date)
    const exportD03Btn = page.getByRole('button', {
      name: '导出单条 Markdown（D-03）',
      exact: true,
    })
    await exportD03Btn.click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    await expect(
      page
        .locator('dialog[open]')
        .getByRole('heading', { level: 2, name: '单条记录 Markdown 预览（D-03 v1）' }),
    ).toBeVisible()

    const d03Md = (await page.getByTestId('markdown-preview-pre').textContent()) ?? ''
    expect(d03Md).toContain('- **导出范围**：单条记录过程快照')
    expect(d03Md).toContain('- **记录编号**：D-03（固定版本 v1）')
    expect(d03Md).toContain('- **去重独立运行数**：0（按原运行去重）')
    expect(d03Md).toContain('日期待补（精度：未知，未推断发生日）')
    expect(d03Md).toContain('未选择随附（本次导出未包含原件字节）')
    expect(d03Md).not.toContain('![')
    expect(d03Md).not.toContain('已随附')
    expect(d03Md).not.toContain('已打包')

    const d03DetailOnly = d03Md.slice(d03Md.indexOf('### D-03（v1）'))
    expect(d03DetailOnly).not.toMatch(/\d{4}-\d{2}-\d{2}/)

    await page.locator('dialog[open]').getByRole('button', { name: '导出 Markdown', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(exportD03Btn).toBeFocused()

    // Verify all 3 logged exports (workflow + E-01 + D-03)
    const finalLog = await readWorkflowLog(page)
    expect(finalLog.exports).toHaveLength(3)
    expect(finalLog.exports[1]!.scope).toBe('record')
    expect(finalLog.exports[1]!.snapshot.scope).toBe('record')
    if (finalLog.exports[1]!.snapshot.scope === 'record') {
      expect(finalLog.exports[1]!.snapshot.record.code).toBe('E-01')
      expect(finalLog.exports[1]!.snapshot.distinctRunCount).toBe(1)
    }
    expect(finalLog.exports[1]!.markdown).toBe(e01Md)

    expect(finalLog.exports[2]!.scope).toBe('record')
    expect(finalLog.exports[2]!.snapshot.scope).toBe('record')
    if (finalLog.exports[2]!.snapshot.scope === 'record') {
      expect(finalLog.exports[2]!.snapshot.record.code).toBe('D-03')
      expect(finalLog.exports[2]!.snapshot.distinctRunCount).toBe(0)
    }
    expect(finalLog.exports[2]!.markdown).toBe(d03Md)

    await unmountWorkflowHarness(page)
    guards.assertClean()
  })
})

test.describe('G07 gaps & todos keyboard editing and synchronous cross-workflow isolation', () => {
  test('adds and removes gaps/todos via Enter with focus preservation, and isolates dirty edits, alerts & open dialogs across workflowKey switch', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 768, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, {
      workflowKey: 'wf-a',
    })

    // --- Gaps keyboard add & remove ---
    const newGapInput = page.getByLabel('新增缺口或未决事项', { exact: true })
    await expect(page.getByTestId('workflow-gaps-list').locator('li')).toHaveCount(2)

    // Empty Enter shows validation error and keeps focus on newGapInput
    await newGapInput.focus()
    await page.keyboard.press('Enter')
    await expect(newGapInput).toHaveAttribute('aria-invalid', 'true')
    await expect(newGapInput).toBeFocused()

    await newGapInput.fill('待补测 550 ℃ 样品的 EIS 交流阻抗谱')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-gaps-list').locator('li')).toHaveCount(3)
    await expect(newGapInput).toHaveValue('')
    await expect(newGapInput).toBeFocused()

    // Remove gaps via keyboard Enter down to empty -> focus NEVER drops to document.body
    const removeGap2Btn = page.getByRole('button', {
      name: '移除第 2 条缺口与未决事项',
      exact: true,
    })
    await removeGap2Btn.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-gaps-list').locator('li')).toHaveCount(2)
    let focus = await getActiveFocusInfo(page)
    expect(focus.isBody).toBe(false)
    expect(focus.isConnected).toBe(true)
    expect(focus.tagName).toBe('BUTTON')

    // Remove remaining 2 gaps via Enter on currently focused remove button
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-gaps-list').locator('li')).toHaveCount(1)
    focus = await getActiveFocusInfo(page)
    expect(focus.isBody).toBe(false)
    expect(focus.isConnected).toBe(true)
    expect(focus.tagName).toBe('BUTTON')

    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-gaps-list')).toHaveCount(0)
    await expect(newGapInput).toBeFocused()

    // Add a dirty Workflow-A marker gap
    await newGapInput.fill('WF-A-ONLY-DIRTY-GAP-MARKER')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-gaps-list').locator('li')).toHaveCount(1)

    // --- Todos keyboard add & remove ---
    const newTodoInput = page.getByLabel('新增待办或下一步', { exact: true })
    await expect(page.getByTestId('workflow-todos-list').locator('li')).toHaveCount(2)

    await newTodoInput.fill('WF-A-ONLY-DIRTY-TODO-MARKER')
    await newTodoInput.press('Enter')
    await expect(page.getByTestId('workflow-todos-list').locator('li')).toHaveCount(3)
    await expect(newTodoInput).toHaveValue('')
    await expect(newTodoInput).toBeFocused()

    const removeTodo1Btn = page.getByRole('button', {
      name: '移除第 1 条待办与下一步',
      exact: true,
    })
    await removeTodo1Btn.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-todos-list').locator('li')).toHaveCount(2)
    focus = await getActiveFocusInfo(page)
    expect(focus.isBody).toBe(false)
    expect(focus.isConnected).toBe(true)
    expect(focus.tagName).toBe('BUTTON')

    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-todos-list').locator('li')).toHaveCount(1)
    focus = await getActiveFocusInfo(page)
    expect(focus.isBody).toBe(false)
    expect(focus.isConnected).toBe(true)

    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-todos-list')).toHaveCount(0)
    await expect(newTodoInput).toBeFocused()

    await newTodoInput.fill('WF-A-ONLY-DIRTY-TODO-FINAL')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('workflow-todos-list').locator('li')).toHaveCount(1)

    // --- Dirty state + active role="alert" + open Remove <dialog> on Workflow A ---
    await page.getByLabel('工作流标题').fill('   ')
    await page.getByRole('button', { name: '保存工作流', exact: true }).click()
    await expect(page.getByTestId('workflow-validation-alert')).toBeVisible()
    await expect(page.locator('[role="alert"]')).toHaveCount(1)

    // Open Step 1 remove confirmation dialog while alert is still visible
    await page
      .getByTestId('workflow-step-step-1')
      .getByRole('button', { name: /^移除步骤 1/ })
      .click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('有未保存修改')

    // Switch synchronously to Workflow B via setState({ workflowKey: 'wf-b', ... })
    await setWorkflowHarnessState(page, {
      workflowKey: 'wf-b',
      snapshot: WORKFLOW_B_SNAPSHOT,
      methodLabel: 'HER 电解液浓度标准筛选模板',
      offline: false,
    })

    // Zero stale edits, zero alerts, zero open <dialog> from Workflow A leak into Workflow B
    await expect(page.getByTestId('workflow-code-badge')).toHaveText('WF-2026-B · v3')
    await expect(page.getByTestId('workflow-view')).toHaveAttribute(
      'data-workflow-code',
      'WF-2026-B',
    )
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('与当前已保存版本一致')
    await expect(page.getByLabel('工作流标题')).toHaveValue(WORKFLOW_B_SNAPSHOT.title)
    await expect(page.getByLabel('研究问题')).toHaveValue(WORKFLOW_B_SNAPSHOT.question)
    await expect(page.getByTestId('workflow-run-count-value')).toHaveText('1')
    await expect(page.getByTestId('workflow-method-badge')).toContainText(
      '关联方法：HER 电解液浓度标准筛选模板',
    )
    expect(await getStepIdsInDomOrder(page)).toEqual(['step-1'])
    await expect(page.getByTestId('workflow-gaps-list')).toHaveCount(0)
    await expect(page.getByTestId('workflow-todos-list').locator('li')).toHaveCount(1)

    const workflowBBodyText = await page.getByTestId('workflow-view').innerText()
    expect(workflowBBodyText).not.toContain('WF-A-ONLY-DIRTY-GAP-MARKER')
    expect(workflowBBodyText).not.toContain('WF-A-ONLY-DIRTY-TODO-MARKER')
    expect(workflowBBodyText).not.toContain('WF-A-ONLY-DIRTY-TODO-FINAL')
    expect(workflowBBodyText).not.toContain('Ni-Fe 催化剂析氧活性筛选')

    // Also verify switching workflowKey while Markdown preview <dialog> is open + dirty title leaks nothing
    await page.getByLabel('工作流标题').fill('WF-B-UNSAVED-TEMP-TITLE')
    await page.getByRole('button', { name: '预览过程 Markdown', exact: true }).click()
    await expect(page.locator('dialog[open]')).toHaveCount(1)
    await expect(page.getByTestId('markdown-preview-pre')).toContainText('WF-B-UNSAVED-TEMP-TITLE')

    await setWorkflowHarnessState(page, {
      workflowKey: 'wf-b-reset',
      snapshot: WORKFLOW_B_SNAPSHOT,
      methodLabel: null,
    })

    await expect(page.locator('dialog[open]')).toHaveCount(0)
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('与当前已保存版本一致')
    await expect(page.getByLabel('工作流标题')).toHaveValue(WORKFLOW_B_SNAPSHOT.title)
    await expect(page.getByTestId('workflow-method-badge')).toContainText('无关联方法模板')
    const afterSecondSwitchText = await page.getByTestId('workflow-view').innerText()
    expect(afterSecondSwitchText).not.toContain('WF-B-UNSAVED-TEMP-TITLE')

    await unmountWorkflowHarness(page)
    guards.assertClean()
  })

  test('REQ-G07-01: preserves dirty edits on same-workflow asOf refresh and blocks ambiguous duplicate-record single export in real Edge', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountWorkflowHarness(page, baseURL, { workflowKey: 'wf-req-07' })

    const titleInput = page.getByLabel('工作流标题')
    const dirtyTitle = '用户已编辑但尚未保存的新标题'
    await titleInput.fill(dirtyTitle)
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('有未保存修改')

    // Same workflowKey & same version, parent only refreshes asOf -> dirty title MUST be preserved!
    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g07Workflow
      if (!handle) throw new Error('Missing __g07Workflow harness')
      const current = handle.getState().snapshot
      handle.setState({
        snapshot: {
          ...current,
          asOf: '2026-12-30T00:00:00Z',
        },
      })
    })

    await expect(titleInput).toHaveValue(dirtyTitle)
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('有未保存修改')
    const refreshNotice = page.getByTestId('workflow-refresh-notice')
    await expect(refreshNotice).toBeVisible()
    await expect(refreshNotice).toContainText('2026-12-30T00:00:00Z')

    // Explicitly adopting latest snapshot replaces draft cleanly
    await refreshNotice.getByRole('button', { name: '采用最新快照', exact: true }).click()
    await expect(refreshNotice).toHaveCount(0)
    await expect(page.getByTestId('workflow-dirty-indicator')).toHaveText('与当前已保存版本一致')
    await expect(page.getByTestId('workflow-view')).toContainText('2026-12-30T00:00:00Z')

    // Duplicate record code (E-01 v2 + E-01 v3 appended) must disable single-record export cleanly
    await page.evaluate(() => {
      const handle = (window as HarnessWindow).__g07Workflow
      if (!handle) throw new Error('Missing __g07Workflow harness')
      const current = handle.getState().snapshot
      const firstRecord = current.records[0]
      if (!firstRecord) throw new Error('Missing first record')
      handle.setState({
        workflowKey: 'wf-req-07-dup',
        snapshot: {
          ...current,
          records: [
            ...current.records,
            {
              ...firstRecord,
              version: firstRecord.version + 1,
              body: '重复编号的不同版本正文',
            },
          ],
        },
      })
    })

    await expect(page.getByTestId('workflow-record-duplicate-E-01')).toHaveCount(2)
    const dupExportButtons = page.getByRole('button', {
      name: '导出单条 Markdown（E-01）',
      exact: true,
    })
    await expect(dupExportButtons).toHaveCount(2)
    await expect(dupExportButtons.nth(0)).toBeDisabled()
    await expect(dupExportButtons.nth(1)).toBeDisabled()

    await unmountWorkflowHarness(page)
    guards.assertClean()
  })
})
