import { expect, test, type Page } from '@playwright/test'
import type * as RevisionHarnessModule from '../../../../web/src/features/revisions/harness.ts'
import type { RevisionEvidenceWorkspaceStateSnapshot } from '../../../../web/src/features/revisions/types.ts'

type RevisionHarnessApi = typeof RevisionHarnessModule
type RevisionHarnessController = ReturnType<RevisionHarnessApi['mountRevisionEvidenceHarness']>

type HarnessWindow = Window & {
  __a12Revisions?: RevisionHarnessController | undefined
  __a12HarnessModule?: RevisionHarnessApi | undefined
}

const HARNESS_PATH = '/src/features/revisions/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const FORBIDDEN_SECRET_MARKERS = [
  'Bearer ',
  'SECRET_A12_TOKEN_',
  'Authorization:',
  'x-session-token',
  'internal.local',
] as const

type PageGuards = {
  apiWrites: string[]
  pageErrors: string[]
  consoleMessages: string[]
  assertClean: () => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const pageErrors: string[] = []
  const consoleMessages: string[] = []

  page.on('request', (request) => {
    let parsed: URL
    try {
      parsed = new URL(request.url())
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
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  page.on('console', (msg) => {
    consoleMessages.push(`[${msg.type()}] ${msg.text()}`)
  })

  return {
    apiWrites,
    pageErrors,
    consoleMessages,
    assertClean() {
      expect(apiWrites, 'Expected zero POST/PUT/PATCH/DELETE requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      for (const entry of consoleMessages) {
        for (const marker of FORBIDDEN_SECRET_MARKERS) {
          expect(entry, `Forbidden secret marker leaked to console: ${entry}`).not.toContain(marker)
        }
      }
    },
  }
}

async function unmountHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__a12Revisions) {
      win.__a12Revisions.unmount()
      win.__a12Revisions = undefined
    }
  })
}

async function mountHarness(
  page: Page,
  options: RevisionHarnessModule.MountRevisionHarnessOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__a12Revisions) {
        win.__a12Revisions.unmount()
        win.__a12Revisions = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as RevisionHarnessApi
      win.__a12HarnessModule = mod
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__a12Revisions = mod.mountRevisionEvidenceHarness(freshRoot, opts)
    },
    { modulePath: HARNESS_PATH, opts: options },
  )
  await expect(page.locator('[data-a12-workspace="ready"]')).toBeVisible()
  return guards
}

async function readState(page: Page): Promise<RevisionEvidenceWorkspaceStateSnapshot> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__a12Revisions
    if (!handle) throw new Error('Missing window.__a12Revisions handle')
    return JSON.parse(JSON.stringify(handle.getState())) as RevisionEvidenceWorkspaceStateSnapshot
  })
}

async function readLog(page: Page): Promise<RevisionHarnessModule.RevisionHarnessEventLog> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__a12Revisions
    if (!handle) throw new Error('Missing window.__a12Revisions handle')
    return JSON.parse(JSON.stringify(handle.getLog())) as RevisionHarnessModule.RevisionHarnessEventLog
  })
}

async function inspectViewportControls(
  page: Page,
  viewportWidth: number,
  scopeSelector?: string,
): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(overflow).toBeLessThanOrEqual(viewportWidth)

  const issues = await page.evaluate((selector) => {
    const root: ParentNode = selector ? (document.querySelector(selector) ?? document) : document
    const problems: string[] = []

    const isVisible = (el: HTMLElement): boolean => {
      if (el.getAttribute('aria-hidden') === 'true') return false
      let cur: HTMLElement | null = el
      while (cur) {
        if (cur.hasAttribute('hidden')) return false
        const style = window.getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        cur = cur.parentElement
      }
      const rect = el.getBoundingClientRect()
      return rect.width > 1 && rect.height > 1
    }

    for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
      if (!isVisible(btn)) continue
      const rect = btn.getBoundingClientRect()
      if (rect.height < 43.5) {
        problems.push(`button "${btn.textContent?.trim()}" height=${rect.height.toFixed(1)}px`)
      }
    }

    for (const field of Array.from(
      root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        'input, textarea, select',
      ),
    )) {
      if (field instanceof HTMLInputElement && field.type === 'checkbox') continue
      if (!isVisible(field)) continue
      const fontSize = Number.parseFloat(window.getComputedStyle(field).fontSize)
      if (Number.isNaN(fontSize) || fontSize < 16) {
        problems.push(`${field.tagName.toLowerCase()} fontSize=${fontSize}px`)
      }
    }

    return problems
  }, scopeSelector ?? null)

  expect(issues).toEqual([])
}

test.describe('A12 responsive layout, touch targets, and input font-size across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`EvidenceLocatorPanel, RevisionDiffPanel, and Adopt Dialog at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountHarness(page, { scenario: 'conflict', initialTab: 'evidence' })

      try {
        await expect(page.locator('[data-panel="evidence-locators"]')).toBeVisible()
        await inspectViewportControls(page, viewport.width)

        await page.locator('[data-workspace-tab="revisions"]').click()
        await expect(page.locator('[data-panel="revision-diff"]')).toBeVisible()
        await inspectViewportControls(page, viewport.width)

        await page.getByTestId('adopt-server-btn').click()
        const dialog = page.locator('dialog[open]')
        await expect(dialog).toBeVisible()
        await inspectViewportControls(page, viewport.width, 'dialog[open]')

        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
      } finally {
        await unmountHarness(page)
        guards.assertClean()
      }
    })
  }
})

test.describe('A12 evidence locators & three-way revision diff real-browser verification', () => {
  test('verifies Chinese+emoji code points, EXIF 6 rotated PNG normalized region, spreadsheet cell, whole-source no-precision, and v1->v2/v3 cross-version projection', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountHarness(page, { scenario: 'conflict', initialTab: 'evidence' })

    try {
      // 1. Pinned text locator preserves Chinese + astral emoji without UTF-16 drift
      await expect(page.getByTestId('evidence-text-excerpt-0')).toContainText(
        '阴极电位−1.40 V，🇨🇳控温25.0℃',
      )

      // 2. Pinned EXIF 6 rotated PNG actually loads as real raster PNG (60x40) with full stage alignment & region overlay
      const stage = page.getByTestId('evidence-image-stage-1')
      const img = stage.locator('img')
      await expect(img).toBeVisible()
      await expect
        .poll(() =>
          img.evaluate((el) => {
            if (!(el instanceof HTMLImageElement)) return { complete: false, w: 0, h: 0 }
            return { complete: el.complete, w: el.naturalWidth, h: el.naturalHeight }
          }),
        )
        .toEqual({ complete: true, w: 60, h: 40 })
      const alignment = await stage.evaluate((stageEl) => {
        const imgEl = stageEl.querySelector('img')
        if (!imgEl) return null
        const s = stageEl.getBoundingClientRect()
        const i = imgEl.getBoundingClientRect()
        return {
          dx: Math.abs(i.width - s.width),
          dy: Math.abs(i.height - s.height),
          stageRatio: s.width / s.height,
        }
      })
      expect(alignment).not.toBeNull()
      // EXIF 6 rotates 60x40 -> 40x60 portrait stage (ratio ~ 2/3) and rotated bitmap fills 100% of stage!
      expect(alignment!.stageRatio).toBeCloseTo(40 / 60, 1)
      expect(alignment!.dx).toBeLessThanOrEqual(2.5)
      expect(alignment!.dy).toBeLessThanOrEqual(2.5)
      await expect(page.getByTestId('evidence-region-overlay-1')).toBeVisible()
      await expect(page.getByTestId('evidence-region-meta-1')).toContainText('EXIF 6')

      // 3. Spreadsheet cell AB12 & whole-source no-precision (zero fabricated coordinates)
      await expect(page.getByTestId('evidence-cell-2')).toContainText('AB12')
      await expect(page.getByTestId('evidence-none-3')).toContainText('未补造')

      // 4. Cross-version v1 -> v2 reorder keeps v1 pinned while projecting to v2 page 2; v3 derived marks unmappable
      const regionCard = page.locator('[data-evidence-card="1"]')
      await expect(regionCard).toHaveAttribute('data-pinned-version', '1')
      const versionSelect = regionCard.locator('select')
      await versionSelect.selectOption('2')
      await expect(page.getByTestId('evidence-projection-1')).toHaveAttribute(
        'data-projection-status',
        'reordered',
      )
      await expect(page.getByTestId('evidence-projection-1')).toContainText('第 2 页')
      await expect(regionCard).toHaveAttribute('data-pinned-version', '1')

      await versionSelect.selectOption('3')
      await expect(page.getByTestId('evidence-projection-1')).toHaveAttribute(
        'data-projection-status',
        'unmappable',
      )

      // 5. Interactive Chinese+emoji UTF-16 selection -> code-point conversion & mid-surrogate rejection
      const textarea = page.getByLabel(/原文（可拖选/)
      await textarea.evaluate((el) => {
        const ta = el as HTMLTextAreaElement
        const target = '👨‍🔬补加50 μL'
        const idx = ta.value.indexOf(target)
        ta.focus()
        ta.setSelectionRange(idx, idx + target.length)
      })
      await page.getByRole('button', { name: '按当前选区换算码点' }).click()
      await expect(page.getByTestId('builder-text-preview')).toContainText('👨‍🔬补加50 μL')
      await page.getByTestId('create-source-ref-btn').click()
      await expect(page.getByTestId('locator-builder-notice')).toContainText('已固定至来源 v1')

      // Mid-surrogate boundary splitting 🧪 (0..1) must be rejected
      await textarea.evaluate((el) => {
        const ta = el as HTMLTextAreaElement
        ta.focus()
        ta.setSelectionRange(0, 1)
      })
      await page.getByRole('button', { name: '按当前选区换算码点' }).click()
      await expect(page.getByTestId('locator-builder-error')).toContainText('代理对')

      // 6. Whole-source no-precision builder creates SourceRef with NO locator key
      await page.locator('[data-locator-mode-tab="none"]').click()
      await page.getByTestId('create-source-ref-btn').click()

      const log = await readLog(page)
      expect(log.createdSourceRefs).toHaveLength(2)
      expect(log.createdSourceRefs[0]?.locator?.kind).toBe('text')
      expect('locator' in log.createdSourceRefs[1]!).toBe(false)
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })

  test('enforces hard conflict non-overwrite gate, stale v2->v3 preservation, malformed receipt/secret masking, explicit merge, save_as_new, and scope isolation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountHarness(page, { scenario: 'conflict', initialTab: 'revisions' })

    try {
      const submitBtn = page.getByTestId('submit-merge-btn')
      // Hard gate: undecided conflicts MUST disable submit button
      await expect(submitBtn).toBeDisabled()
      await expect(page.getByTestId('unresolved-conflict-count')).toContainText('4 项')
      await expect(page.getByTestId('subsequent-revisions-list')).toContainText('陈博')

      // Resolve all 4 conflicts explicitly (custom body + server result + union sourceRefs/relatedIds)
      await page.locator('[data-choice-btn="body:custom"]').click()
      const customMerge = page.locator('[data-custom-merge-input="body"]')
      await customMerge.fill('🧪Edge实测合并正文：保留 −1.45 V 与 −1.50 V 对照。')
      await page.locator('[data-choice-btn="section:result:server"]').click()
      await page.locator('[data-choice-btn="sourceRefs:union"]').click()
      await expect(submitBtn).toBeDisabled()
      await page.locator('[data-choice-btn="relatedIds:union"]').click()
      await expect(submitBtn).toBeEnabled()

      // 1. Secret-bearing server error NEVER leaks raw token/URL into DOM
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.injectNextPatchSecretError()
      })
      await submitBtn.click()
      await expect(page.getByTestId('revision-error-alert')).toContainText('服务暂不可用')
      const bodyText = await page.evaluate(() => document.body.textContent ?? '')
      expect(bodyText).not.toContain('SECRET_A12_TOKEN_999')
      expect(bodyText).not.toContain('Bearer ')
      expect(bodyText).not.toContain('internal.local')

      // 2. Malformed receipt rejected while preserving custom merge text
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.injectNextPatchMalformedReceipt()
      })
      await submitBtn.click()
      await expect(page.getByTestId('revision-error-alert')).toContainText('修订回执')
      await expect(customMerge).toHaveValue('🧪Edge实测合并正文：保留 −1.45 V 与 −1.50 V 对照。')

      // 3. Subsequent v3 conflict arrival (real A05 baseVersion: 2, base: v2.current) blocks BOTH submit AND adopt-server while keeping typed custom merge text
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.injectNextPatchConflictV3()
      })
      await submitBtn.click()
      await expect(page.getByTestId('stale-conflict-alert')).toBeVisible()
      await expect(submitBtn).toBeDisabled()
      await expect(page.getByTestId('adopt-server-btn')).toBeDisabled()

      // Load v3 diff -> preserves true v1 ancestor (v2 remote_only procedure stays remote_only!), displays v2 + v3 revisions, preserves custom text
      await page.getByTestId('load-newer-conflict-btn').click()
      await expect(page.getByTestId('subsequent-revisions-list')).toContainText('林工')
      await expect(page.locator('[data-diff-field="section:procedure"]')).toHaveAttribute(
        'data-diff-status',
        'remote_only',
      )
      await expect(submitBtn).toBeDisabled()

      await page.locator('[data-choice-btn="body:custom"]').click()
      await expect(page.locator('[data-custom-merge-input="body"]')).toHaveValue(
        '🧪Edge实测合并正文：保留 −1.45 V 与 −1.50 V 对照。',
      )
      await page.locator('[data-choice-btn="section:result:server"]').click()
      await page.locator('[data-choice-btn="sourceRefs:union"]').click()
      await page.locator('[data-choice-btn="relatedIds:union"]').click()
      await expect(submitBtn).toBeEnabled()

      // Save as new on running experiment blocks without confirmExecution, then succeeds once explicitly checked
      await page.getByTestId('save-as-new-btn').click()
      await expect(page.getByTestId('revision-error-alert')).toContainText('独立运行次数')
      await page.getByTestId('confirm-execution-checkbox').check()
      await page.getByTestId('save-as-new-btn').click()
      await expect(page.getByTestId('revision-status-notice')).toContainText('另存为独立新记录')

      // Now submit explicit merge against v3 -> advances cleanly to v4
      await submitBtn.click()
      await expect(page.getByTestId('revision-status-notice')).toContainText('已写入服务器 v4')

      const stateAfterMerge = await readState(page)
      expect(stateAfterMerge.committedVersion).toBe(4)
      expect(stateAfterMerge.hasActiveConflict).toBe(false)

      const log = await readLog(page)
      expect(log.creates).toHaveLength(1)
      expect(log.resolvedOutcomes.some((o) => o.strategy === 'merge_selected' && o.nextVersion === 4)).toBe(true)
      const finalMergePatch = log.patches[log.patches.length - 1]?.patch
      expect(finalMergePatch?.baseVersion).toBe(3)
      // Collaborator's v2 remote_only procedure MUST NOT have been reverted by v3 merge!
      expect(finalMergePatch?.changes.sections?.procedure).toBeUndefined()

      // 4. Synchronous scope switch isolates account B cleanly
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.switchToScopeB()
      })
      await expect(page.getByRole('heading', { level: 1 })).toContainText('账号 B 独立研究记录')
      const scopeBState = await readState(page)
      expect(scopeBState.hasActiveConflict).toBe(false)
      expect(scopeBState.committedVersion).toBe(1)
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })

  test('REQ-A12-01 fault probes: blocks cross-record B conflict, stale v2 adopt after v3, reused IDs/mutated runId/dropped events, same-version local.body drift, and isolates observer throws', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountHarness(page, { scenario: 'conflict', initialTab: 'revisions' })

    try {
      const submitBtn = page.getByTestId('submit-merge-btn')

      // 1. Save as new reusing source recordId MUST fail with INVALID_RECEIPT
      await page.getByTestId('confirm-execution-checkbox').check()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.injectNextCreateReusedSourceRecordId()
      })
      await page.getByTestId('save-as-new-btn').click()
      await expect(page.getByTestId('revision-error-alert')).toContainText('修订回执')

      // Select all 4 conflicts with custom body merge text
      await page.locator('[data-choice-btn="body:custom"]').click()
      const customMerge = page.locator('[data-custom-merge-input="body"]')
      await customMerge.fill('🧪REQ-A12-01 Edge 保留合并正文')
      await page.locator('[data-choice-btn="section:result:local"]').click()
      await page.locator('[data-choice-btn="sourceRefs:local"]').click()
      await page.locator('[data-choice-btn="relatedIds:local"]').click()
      await expect(submitBtn).toBeEnabled()

      // 2. Cross-record B VERSION_CONFLICT MUST NOT load B body
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.injectNextPatchCrossRecordConflictB()
      })
      await submitBtn.click()
      await expect(page.getByTestId('revision-error-alert')).toContainText('跨记录冲突')
      await expect(page.getByTestId('load-newer-conflict-btn')).toHaveCount(0)

      // 3. Reused revisionId, mutated runId, and full detail dropping events ALL rejected while keeping custom text
      for (const injectFn of [
        'injectNextPatchReusedRevisionId',
        'injectNextPatchMutatedRunId',
        'injectNextPatchDroppedEventsDetail',
      ] as const) {
        await page.evaluate((fnName) => {
          ;(window as HarnessWindow).__a12Revisions?.[fnName]()
        }, injectFn)
        await submitBtn.click()
        await expect(page.getByTestId('revision-error-alert')).toContainText('修订回执')
        await expect(customMerge).toHaveValue('🧪REQ-A12-01 Edge 保留合并正文')
      }

      // 4. Same-version local.body update clears fieldChoices (disabling submit) while preserving custom text
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.pushUpdatedLocalBodySameVersion(
          '🧪同版本更新后的本机正文',
        )
      })
      await expect(submitBtn).toBeDisabled()
      await page.locator('[data-choice-btn="body:custom"]').click()
      await expect(page.locator('[data-custom-merge-input="body"]')).toHaveValue(
        '🧪REQ-A12-01 Edge 保留合并正文',
      )

      // 5. Re-confirm and submit valid v3 while onConflictResolved throws -> stays committed & synced at v3!
      await page.locator('[data-choice-btn="section:result:local"]').click()
      await page.locator('[data-choice-btn="sourceRefs:local"]').click()
      await page.locator('[data-choice-btn="relatedIds:local"]').click()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.injectNextObserverThrow()
      })
      await submitBtn.click()
      await expect(page.getByTestId('revision-status-notice')).toContainText('已写入服务器 v3')
      await expect(page.getByTestId('revision-error-alert')).toHaveCount(0)

      const committedState = await readState(page)
      expect(committedState.committedVersion).toBe(3)
      expect(committedState.hasActiveConflict).toBe(false)
      expect(committedState.saveState).toEqual({ state: 'synced' })

      // 6. Remount conflict v2 in fresh scope and advance record to v3 -> adopt-server-btn MUST be disabled with stale-version-alert
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.remountScopeAConflictV2()
      })
      await expect(page.getByTestId('adopt-server-btn')).toBeEnabled()
      await page.evaluate(() => {
        ;(window as HarnessWindow).__a12Revisions?.pushRecordVersionV3()
      })
      await expect(page.getByTestId('stale-version-alert')).toBeVisible()
      await expect(page.getByTestId('adopt-server-btn')).toBeDisabled()
      await expect(page.getByTestId('submit-merge-btn')).toBeDisabled()
    } finally {
      await unmountHarness(page)
      guards.assertClean()
    }
  })
})
