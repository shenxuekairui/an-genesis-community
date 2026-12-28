// Smoke-safe Playwright Microsoft Edge black-box suite for G09 (AC02, AC03, AC04, AC09).
// Compatible with `npm run smoke`: NO PostgreSQL, NO hardcoded port, uses Playwright baseURL `/`
// and isolated ephemeral IndexedDB names (`synthetic-g09-<uuid>`).
import { randomUUID } from 'node:crypto'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import type { CreateSource, Session, SourceReceipt } from '../../../../contracts/core.ts'
import { exampleSession } from '../../../../contracts/examples.ts'
import {
  buildA14BoundaryMatrix,
  createOutboundNetworkAuditor,
  createSaveStateTracker,
  evaluateFinalNetworkAudit,
  verifyDirectPairedProbeResponse,
  verifyOriginalVsThumbnailBytes,
  type YiCacheObservation,
} from '../../../scenarios/a/g09-live-adapter.ts'
import {
  G09_IN_SCOPE_ACS,
  assertReportSanitized,
  createG09Report,
  formatG09ReportMarkdown,
  sanitizeDiagnosticText,
  type G09AcResult,
  type G09NetworkObservationScope,
} from '../../../scenarios/a/g09-report.ts'
import {
  DEFAULT_G02_SEED,
  buildShortestFirstPathScript,
  validatePngStructure,
} from '../../../scenarios/a/index.ts'

const MODULES = {
  box: '/src/local/outbox.ts',
  host: '/src/platform/web-capture.tsx',
} as const

type OwnerIdentity = {
  readonly instanceId: string
  readonly userId: string
  readonly spaceId: string
  readonly generation: string
}

const SMOKE_NETWORK_OBSERVATION_SCOPE: G09NetworkObservationScope = {
  observedChannels: ['playwright_page_http_requests', 'playwright_page_websockets'],
  unobservedChannels: [
    'service_worker_background_fetches_outside_page_events',
    'browser_subprocesses_or_os_raw_sockets_outside_playwright',
    'backend_api_server_hooks_not_running_in_smoke_mode',
  ],
}

function attachNetworkAudit(
  context: BrowserContext,
  auditor: ReturnType<typeof createOutboundNetworkAuditor>,
): void {
  context.on('page', (page) => {
    page.on('request', (req) => {
      auditor.recordUrl(req.url())
    })
    page.on('websocket', (ws) => {
      auditor.recordWebSocketUrl(ws.url())
    })
  })
}

function bodyField(page: Page) {
  return page.getByLabel('文字说明或粘贴内容')
}

test.describe('G09 smoke-safe Microsoft Edge black-box verification (AC02, AC03, AC04, AC09)', () => {
  test('dual-browser context account isolation, offline capture close/reopen, and same-browser account switch (AC02, AC03)', async ({
    browser,
  }) => {
    const auditor = createOutboundNetworkAuditor()
    const saveTracker = createSaveStateTracker()
    const shortest = buildShortestFirstPathScript(DEFAULT_G02_SEED)
    const shortestPng = shortest.mediaAssets.find((asset) => asset.assetId === 'notebook-shortest-p1')
    expect(shortestPng).toBeDefined()
    if (!shortestPng) {
      throw new Error('Expected G02 notebook-shortest-p1.png asset')
    }

    const dbName = `synthetic-g09-${randomUUID()}`
    const draftId = randomUUID()
    const jiaSession: Session = {
      ...exampleSession,
      userId: randomUUID(),
      spaceId: randomUUID(),
      aiEnabled: false,
    }
    const yiSession: Session = {
      ...exampleSession,
      userId: randomUUID(),
      spaceId: randomUUID(),
      aiEnabled: false,
    }
    const jiaOwner1: OwnerIdentity = {
      instanceId: 'synthetic-g09-mobile',
      userId: jiaSession.userId,
      spaceId: jiaSession.spaceId,
      generation: randomUUID(),
    }
    const yiOwner: OwnerIdentity = {
      instanceId: 'synthetic-g09-mobile',
      userId: yiSession.userId,
      spaceId: yiSession.spaceId,
      generation: randomUUID(),
    }
    const jiaOwner2: OwnerIdentity = {
      instanceId: 'synthetic-g09-mobile',
      userId: jiaSession.userId,
      spaceId: jiaSession.spaceId,
      generation: randomUUID(),
    }
    const yiDesktopOwner: OwnerIdentity = {
      instanceId: 'synthetic-g09-desktop',
      userId: yiSession.userId,
      spaceId: yiSession.spaceId,
      generation: randomUUID(),
    }

    const captureText = '合成离线记录：恒电位 −1.40 V ± 0.02 V，25.0 °C，50 μL 🧪'

    const jiaMobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const yiDesktopCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    attachNetworkAudit(jiaMobileCtx, auditor)
    attachNetworkAudit(yiDesktopCtx, auditor)

    try {
      // 1. jia captures G02 PNG + Chinese/scientific-symbol/emoji text on mobile viewport and saves locally.
      saveTracker.record('unsaved')
      const mobilePage1 = await jiaMobileCtx.newPage()
      await mobilePage1.goto('/')
      await mobilePage1.evaluate(
        async ({ modules, name, owner, account, targetDraftId }) => {
          const { openOutbox } = (await import(modules.box)) as typeof import('../../../../web/src/local/outbox.ts')
          const { mountWebCapture } = (await import(modules.host)) as typeof import('../../../../web/src/platform/web-capture.tsx')
          const db = await openOutbox(name)
          const switched = await db.switchOwner(null, owner, account)
          if (!switched) throw new Error('Failed to initialize jia outbox owner')
          const ui = document.createElement('main')
          document.body.replaceChildren(ui)
          const lifetime = new AbortController()
          await mountWebCapture(ui, db, owner, account, targetDraftId, lifetime.signal)
        },
        { modules: MODULES, name: dbName, owner: jiaOwner1, account: jiaSession, targetDraftId: draftId },
      )

      await mobilePage1.locator('[data-capture-action="camera"]').click()
      await bodyField(mobilePage1).fill(captureText)
      await mobilePage1.getByTestId('capture-files-input').setInputFiles({
        name: shortestPng.filename,
        mimeType: shortestPng.mediaType,
        buffer: Buffer.from(shortestPng.content),
      })
      await expect(mobilePage1.getByText(shortestPng.filename, { exact: true }).first()).toBeVisible()
      await mobilePage1.getByRole('button', { name: '保存草稿', exact: true }).click()
      await expect(mobilePage1.locator('[data-save-state="local"]').first()).toBeVisible()
      saveTracker.record('local')
      expect(saveTracker.verifyCausalSequence(false)).toEqual({ ok: true, errors: [] })

      // 2. Close page completely and open a brand-new page in the same context; verify text & PNG SHA-256 survive.
      await mobilePage1.close()
      const mobilePage2 = await jiaMobileCtx.newPage()
      await mobilePage2.goto('/')

      const reopenedCheck = await mobilePage2.evaluate(
        async ({ modules, name, owner, account, targetDraftId }) => {
          const { openOutbox } = (await import(modules.box)) as typeof import('../../../../web/src/local/outbox.ts')
          const { mountWebCapture } = (await import(modules.host)) as typeof import('../../../../web/src/platform/web-capture.tsx')
          const db = await openOutbox(name)
          const row = await db.load(owner, targetDraftId)
          if (!row) throw new Error('Expected jia draft after close and reopen')
          const slot = row.input.files[0]
          if (!slot) throw new Error('Expected PNG slot after reopen')
          const blob = row.blobs.get(slot.localFileId)
          if (!blob) throw new Error('Expected PNG blob after reopen')
          const digestBuf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
          const sha256 = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, '0')).join('')

          const ui = document.createElement('main')
          document.body.replaceChildren(ui)
          const lifetime = new AbortController()
          await mountWebCapture(ui, db, owner, account, targetDraftId, lifetime.signal)
          return {
            version: row.version,
            text: row.input.text,
            filename: slot.name,
            bytes: blob.size,
            sha256,
          }
        },
        { modules: MODULES, name: dbName, owner: jiaOwner1, account: jiaSession, targetDraftId: draftId },
      )

      expect(reopenedCheck).toEqual({
        version: 1,
        text: captureText,
        filename: shortestPng.filename,
        bytes: shortestPng.bytes,
        sha256: shortestPng.sha256,
      })
      await mobilePage2.locator('[data-capture-action="camera"]').click()
      await expect(bodyField(mobilePage2)).toHaveValue(captureText)
      await expect(mobilePage2.getByText(shortestPng.filename, { exact: true }).first()).toBeVisible()

      // 3. Same-browser account switch: jia -> yi -> jia (fresh generation UUID).
      const switchIsolation = await mobilePage2.evaluate(
        async ({ modules, name, fromJia, toYi, yiAcc, backJia, jiaAcc, targetDraftId }) => {
          const { openOutbox } = (await import(modules.box)) as typeof import('../../../../web/src/local/outbox.ts')
          const db = await openOutbox(name)

          const switchedToYi = await db.switchOwner(fromJia, toYi, yiAcc)
          const yiLoadJiaDraft = await db.load(toYi, targetDraftId)
          const yiList = await db.list(toYi)
          const jiaBlockedWhileYiActive = await db
            .load(fromJia, targetDraftId)
            .then(() => 'unexpected_read', (err: Error) => err.message)

          const switchedBack = await db.switchOwner(toYi, backJia, jiaAcc)
          const jiaRecovered = await db.load(backJia, targetDraftId)
          let recoveredSha256: string | null = null
          let recoveredBytes: number | null = null
          if (jiaRecovered && jiaRecovered.input.files[0]) {
            const blob = jiaRecovered.blobs.get(jiaRecovered.input.files[0].localFileId)
            if (blob) {
              recoveredBytes = blob.size
              const digestBuf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
              recoveredSha256 = Array.from(new Uint8Array(digestBuf), (b) =>
                b.toString(16).padStart(2, '0'),
              ).join('')
            }
          }
          db.close()

          return {
            switchedToYi,
            yiLoadJiaDraft,
            yiDraftCount: yiList.drafts.length,
            jiaBlockedWhileYiActive,
            switchedBack,
            recoveredText: jiaRecovered?.input.text ?? null,
            recoveredBytes,
            recoveredSha256,
          }
        },
        {
          modules: MODULES,
          name: dbName,
          fromJia: jiaOwner1,
          toYi: yiOwner,
          yiAcc: yiSession,
          backJia: jiaOwner2,
          jiaAcc: jiaSession,
          targetDraftId: draftId,
        },
      )

      expect(switchIsolation).toEqual({
        switchedToYi: true,
        yiLoadJiaDraft: null,
        yiDraftCount: 0,
        jiaBlockedWhileYiActive: 'STALE_SESSION',
        switchedBack: true,
        recoveredText: captureText,
        recoveredBytes: shortestPng.bytes,
        recoveredSha256: shortestPng.sha256,
      })

      // 4. Separate yiDesktop browser context sees 0 jia drafts even when targeting the same DB name.
      const yiDesktopPage = await yiDesktopCtx.newPage()
      await yiDesktopPage.goto('/')
      const yiDesktopCount = await yiDesktopPage.evaluate(
        async ({ modules, name, owner, account, targetDraftId }) => {
          const { openOutbox } = (await import(modules.box)) as typeof import('../../../../web/src/local/outbox.ts')
          const db = await openOutbox(name)
          const ok = await db.switchOwner(null, owner, account)
          if (!ok) throw new Error('Expected isolated storage in yiDesktop context')
          const loaded = await db.load(owner, targetDraftId)
          const listed = await db.list(owner)
          db.close()
          return { loaded, count: listed.drafts.length }
        },
        {
          modules: MODULES,
          name: dbName,
          owner: yiDesktopOwner,
          account: yiSession,
          targetDraftId: draftId,
        },
      )
      expect(yiDesktopCount).toEqual({ loaded: null, count: 0 })

      const audit = auditor.getAudit()
      expect(audit.aiNetworkCallCount).toBe(0)
      expect(audit.violations).toEqual([])
    } finally {
      await yiDesktopCtx.close()
      await jiaMobileCtx.close()
    }
  })

  test('3x idempotent retry, A14 same-name-different-content ordered slots & external-only zero-upload (AC03, AC04)', async ({
    page,
  }) => {
    const auditor = createOutboundNetworkAuditor()
    page.on('request', (req) => auditor.recordUrl(req.url()))
    page.on('websocket', (ws) => auditor.recordWebSocketUrl(ws.url()))

    const matrix = buildA14BoundaryMatrix(DEFAULT_G02_SEED)
    const [slotFirst, slotSecond] = matrix.sameNamePair
    expect(slotFirst.entry.logicalName).toBe(slotSecond.entry.logicalName)
    expect(slotFirst.entry.sha256).not.toBe(slotSecond.entry.sha256)

    const dbName = `synthetic-g09-${randomUUID()}`
    const draftId = randomUUID()
    const owner: OwnerIdentity = {
      instanceId: 'synthetic-g09-retry',
      userId: exampleSession.userId,
      spaceId: exampleSession.spaceId,
      generation: randomUUID(),
    }

    await page.goto('/')
    const handle = await page.evaluateHandle(
      async ({ modules, name, actor, account, targetDraftId }) => {
        const { openOutbox } = (await import(modules.box)) as typeof import('../../../../web/src/local/outbox.ts')
        const { mountWebCapture } = (await import(modules.host)) as typeof import('../../../../web/src/platform/web-capture.tsx')
        const db = await openOutbox(name)
        if (!(await db.switchOwner(null, actor, account))) {
          throw new Error('Unexpected existing owner')
        }
        const lifetime = new AbortController()
        const ui = document.createElement('main')
        document.body.replaceChildren(ui)

        const createLog: { readonly kind: CreateSource['kind'], readonly key: string, readonly attempt: number }[] = []
        const uploadLog: { readonly sourceId: string, readonly fileId: string, readonly bytes: number }[] = []
        const receiptsBySourceId = new Map<string, SourceReceipt>()
        let firstCreateAttempts = 0
        let abortObserved = false

        const boundSources = {
          assertActive() {},
          async create(source: CreateSource, key: string, signal?: AbortSignal): Promise<SourceReceipt> {
            if (source.kind === 'text') {
              firstCreateAttempts += 1
              createLog.push({ kind: source.kind, key, attempt: firstCreateAttempts })
              if (firstCreateAttempts === 1) {
                // Attempt 1: block until cancelled by user click on 取消本次发送
                await new Promise<void>((_, reject) => {
                  signal?.addEventListener('abort', () => {
                    abortObserved = true
                    reject(signal.reason)
                  })
                })
              }
              if (firstCreateAttempts === 2) {
                // Attempt 2: simulate lost reply / network interruption
                throw new Error('NETWORK_INTERRUPTED')
              }
            } else {
              createLog.push({ kind: source.kind, key, attempt: firstCreateAttempts })
            }

            const sourceId = crypto.randomUUID()
            const files: SourceReceipt['files'] =
              source.kind === 'managed'
                ? source.files.map((file) => ({
                    localFileId: file.localFileId,
                    fileId: crypto.randomUUID(),
                    state: 'pending' as const,
                  }))
                : []
            const receipt: SourceReceipt = { sourceId, version: 1, files }
            receiptsBySourceId.set(sourceId, receipt)
            return receipt
          },
          async check(sourceId: string): Promise<SourceReceipt> {
            const found = receiptsBySourceId.get(sourceId)
            if (!found) throw new Error('NOT_FOUND')
            return found
          },
          async upload(sourceId: string, fileId: string, blob: Blob): Promise<SourceReceipt> {
            uploadLog.push({ sourceId, fileId, bytes: blob.size })
            const existing = receiptsBySourceId.get(sourceId)
            if (!existing) throw new Error('NOT_FOUND')
            const updated: SourceReceipt = {
              ...existing,
              files: existing.files.map((slot) =>
                slot.fileId === fileId ? { ...slot, state: 'verified' as const } : slot,
              ),
            }
            receiptsBySourceId.set(sourceId, updated)
            return updated
          },
        }

        const client = {
          bindSources: () => boundSources,
        }

        await mountWebCapture(ui, db, actor, account, targetDraftId, lifetime.signal, client)

        const inspect = async () => {
          const row = await db.load(actor, targetDraftId)
          if (!row) return null
          const slotDetails: {
            readonly localFileId: string
            readonly name: string
            readonly bytes: number
            readonly sha256: string
          }[] = []
          for (const slot of row.input.files) {
            const blob = row.blobs.get(slot.localFileId)
            if (!blob) throw new Error('Missing slot blob')
            const digestBuf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
            const sha256 = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, '0')).join('')
            slotDetails.push({
              localFileId: slot.localFileId,
              name: slot.name,
              bytes: blob.size,
              sha256,
            })
          }
          return {
            version: row.version,
            text: row.input.text,
            slots: slotDetails,
            external: row.input.external,
          }
        }

        return {
          inspect,
          getStats: () => ({
            createLog: [...createLog],
            uploadLog: [...uploadLog],
            abortObserved,
          }),
        }
      },
      { modules: MODULES, name: dbName, actor: owner, account: exampleSession, targetDraftId: draftId },
    )

    const saveTracker = createSaveStateTracker()
    saveTracker.record('unsaved')

    await page.locator('[data-capture-action="camera"]').click()
    await bodyField(page).fill('A14 同名异容与外链零字节重试验证')

    const filesInput = page.getByTestId('capture-files-input')
    await filesInput.setInputFiles({
      name: slotFirst.entry.logicalName,
      mimeType: slotFirst.entry.mediaType,
      buffer: Buffer.from(slotFirst.content),
    })

    // Register external-only NMR_L18/1/fid between the two same-name managed files.
    await page.getByRole('button', { name: '仅登记位置', exact: true }).click()
    await page.getByLabel('文件或目录位置（必填）').fill('NMR_L18/1/fid')
    await page.getByLabel('所在设备或存储名（可选）').fill('Bruker-400')
    await page.getByRole('button', { name: '添加位置引用', exact: true }).click()

    await filesInput.setInputFiles({
      name: slotSecond.entry.logicalName,
      mimeType: slotSecond.entry.mediaType,
      buffer: Buffer.from(slotSecond.content),
    })

    await page.getByRole('button', { name: '保存草稿', exact: true }).click()
    await expect(page.locator('[data-save-state="local"]').first()).toBeVisible()
    saveTracker.record('local')

    // Verify ordered same-name distinct localFileIds, exact bytes, exact SHA-256s, and external metadata.
    const stored = await handle.evaluate((ctx) => ctx.inspect())
    expect(stored).not.toBeNull()
    expect(stored?.slots).toHaveLength(2)
    expect(stored?.slots[0]?.name).toBe('page.png')
    expect(stored?.slots[1]?.name).toBe('page.png')
    expect(stored?.slots[0]?.localFileId).not.toBe(stored?.slots[1]?.localFileId)
    expect(stored?.slots[0]?.bytes).toBe(slotFirst.entry.bytes)
    expect(stored?.slots[1]?.bytes).toBe(slotSecond.entry.bytes)
    expect(stored?.slots[0]?.sha256).toBe(slotFirst.entry.sha256)
    expect(stored?.slots[1]?.sha256).toBe(slotSecond.entry.sha256)
    expect(stored?.external).toEqual([
      { kind: 'external', locator: 'NMR_L18/1/fid', device: 'Bruker-400' },
    ])

    const retryBtn = page.getByRole('button', { name: '重试同步', exact: true })

    // Attempt 1: start send and abort via 取消本次发送.
    await retryBtn.click()
    saveTracker.record('syncing')
    await expect.poll(() => handle.evaluate((ctx) => ctx.getStats().createLog.length)).toBe(1)
    await page.getByRole('button', { name: '取消本次发送' }).click()
    await expect(retryBtn).toBeEnabled()
    await expect(page.locator('[data-save-state="synced"]')).toHaveCount(0)

    // Attempt 2: lost reply -> transitions to failed (never synced), reusing exact Idempotency-Key.
    await retryBtn.click()
    await expect(page.locator('[data-save-state="failed"]').first()).toBeVisible()
    saveTracker.record('failed')
    await expect(page.locator('[data-save-state="synced"]')).toHaveCount(0)

    // Attempt 3: after failure, SaveStatus exposes "重试" (rather than local-only "重试同步").
    // Succeeds on text + managed (2 PUT uploads) + external (0 PUT uploads),
    // and K2 alone without K3 record pin MUST NOT claim synced.
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect.poll(() => handle.evaluate((ctx) => ctx.getStats().uploadLog.length)).toBe(2)
    await expect(page.locator('[data-save-state="failed"]').first()).toBeVisible()
    await expect(page.locator('[data-save-state="synced"]')).toHaveCount(0)

    const stats = await handle.evaluate((ctx) => ctx.getStats())
    expect(stats.abortObserved).toBe(true)

    const textCreates = stats.createLog.filter((entry) => entry.kind === 'text')
    expect(textCreates).toHaveLength(3)
    expect(new Set(textCreates.map((entry) => entry.key)).size).toBe(1)

    const managedCreates = stats.createLog.filter((entry) => entry.kind === 'managed')
    const externalCreates = stats.createLog.filter((entry) => entry.kind === 'external')
    expect(managedCreates).toHaveLength(1)
    expect(externalCreates).toHaveLength(1)

    // Strictly 2 managed file uploads matching slotFirst & slotSecond byte sizes; 0 uploads for external NMR_L18/1/fid.
    expect(stats.uploadLog.map((u) => u.bytes)).toEqual([
      slotFirst.entry.bytes,
      slotSecond.entry.bytes,
    ])

    expect(saveTracker.verifyCausalSequence(false)).toEqual({ ok: true, errors: [] })

    const audit = auditor.getAudit()
    expect(audit.aiNetworkCallCount).toBe(0)
    expect(audit.violations).toEqual([])
  })

  test('zero-AI loopback enforcement, real Edge thumbnail-vs-original verification, and sanitized G09 report validation (AC09)', async ({
    browser,
  }) => {
    const auditor = createOutboundNetworkAuditor()
    const ctxA = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } })
    attachNetworkAudit(ctxA, auditor)
    attachNetworkAudit(ctxB, auditor)

    try {
      const pageA = await ctxA.newPage()
      const pageB = await ctxB.newPage()
      await pageA.goto('/')
      await pageB.goto('/')

      const shortestPng = buildShortestFirstPathScript(DEFAULT_G02_SEED).mediaAssets.find(
        (asset) => asset.assetId === 'notebook-shortest-p1',
      )
      expect(shortestPng).toBeDefined()
      if (!shortestPng) {
        throw new Error('Missing G02 notebook-shortest-p1.png asset')
      }

      const structure = validatePngStructure(shortestPng.content)
      expect(structure.ok).toBe(true)

      // Decode original PNG in real Edge and re-encode a scaled JPEG thumbnail via Canvas.
      const thumbArray = await pageA.evaluate(async (rawBytes) => {
        const blob = new Blob([new Uint8Array(rawBytes)], { type: 'image/png' })
        const url = URL.createObjectURL(blob)
        try {
          const img = new Image()
          img.src = url
          await img.decode()
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.floor(img.naturalWidth / 2))
          canvas.height = Math.max(1, Math.floor(img.naturalHeight / 2))
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('2D canvas unavailable')
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          const thumbBlob = await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(
              (result) => (result ? resolve(result) : reject(new Error('toBlob returned null'))),
              'image/jpeg',
              0.85,
            )
          })
          return Array.from(new Uint8Array(await thumbBlob.arrayBuffer()))
        } finally {
          URL.revokeObjectURL(url)
        }
      }, Array.from(shortestPng.content))

      const thumbBytes = new Uint8Array(thumbArray)
      const okParity = verifyOriginalVsThumbnailBytes({
        expectedBytes: shortestPng.bytes,
        expectedSha256: shortestPng.sha256,
        downloadedOriginal: shortestPng.content,
        downloadedThumbnail: thumbBytes,
      })
      expect(okParity.ok).toBe(true)
      expect(okParity.thumbnailBytes).toBeGreaterThan(0)
      expect(okParity.thumbnailSha256).not.toBe(okParity.originalSha256)

      // Negative guard: substituting thumbnail bytes as original must fail verification.
      const badSubstitution = verifyOriginalVsThumbnailBytes({
        expectedBytes: shortestPng.bytes,
        expectedSha256: shortestPng.sha256,
        downloadedOriginal: thumbBytes,
        downloadedThumbnail: thumbBytes,
      })
      expect(badSubstitution.ok).toBe(false)
      expect(badSubstitution.errors.length).toBeGreaterThan(0)

      // Real Edge CacheStorage + PerformanceResourceTiming observation check (never hardcodes cacheHit=false).
      const timingProbeUrl = new URL('/__g09-nonexistent-cache-probe', pageB.url()).href
      const pwProbePromise = pageB.waitForResponse((res) => res.url() === timingProbeUrl)
      const timingEval = await pageB.evaluate(async (url) => {
        performance.clearResourceTimings()
        const res = await fetch(url, { cache: 'default' })
        await res.arrayBuffer()
        let cacheStorageHit = false
        if (typeof caches !== 'undefined') {
          for (const name of await caches.keys()) {
            const cache = await caches.open(name)
            if (await cache.match(url)) {
              cacheStorageHit = true
              break
            }
          }
        }
        let transferSize: number | null = null
        const deadline = Date.now() + 250
        while (transferSize === null) {
          const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
          for (let i = entries.length - 1; i >= 0; i -= 1) {
            const entry = entries[i]
            if (entry && entry.name === url && typeof entry.transferSize === 'number') {
              transferSize = entry.transferSize
              break
            }
          }
          if (transferSize !== null || Date.now() >= deadline) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        return { cacheStorageHit, transferSize, age: res.headers.get('age') }
      }, timingProbeUrl)
      const pwProbeResp = await pwProbePromise
      const observedMiss: YiCacheObservation = {
        status: 'observed',
        channel: 'browser_cache_storage_and_timing',
        cacheStorageHit: timingEval.cacheStorageHit,
        fromServiceWorker: pwProbeResp.fromServiceWorker(),
        transferSize: timingEval.transferSize,
        ageHeader: timingEval.age,
      }
      expect(timingEval.transferSize).not.toBeNull()
      expect(timingEval.transferSize ?? 0).toBeGreaterThan(0)

      // Strict direct paired probe check (positive pass + exact bae791a fault injection failure).
      const strict404Bytes = new TextEncoder().encode(
        JSON.stringify({
          error: {
            code: 'NOT_FOUND',
            requestId: 'req-smoke-01',
            retryable: false,
            message: '请求未完成，请检查输入和权限',
          },
        }),
      )
      const validProbe = verifyDirectPairedProbeResponse({
        probeId: 'smoke-paired-probe',
        alias: 'file:shortest-photo',
        jiaStatus: 200,
        jiaBytes: shortestPng.content,
        expectation: {
          kind: 'binary',
          expectedBytes: shortestPng.bytes,
          expectedSha256: shortestPng.sha256,
          expectedMediaMagic: 'png',
        },
        yiStatus: 404,
        yiBytes: strict404Bytes,
        yiCacheControl: 'no-store',
        yiCacheObservation: observedMiss,
      })
      expect(validProbe.ok).toBe(true)
      expect(validProbe.errors).toEqual([])

      // Exact bae791a negative mutation: jia 200 0 bytes + yi 404 carrying jia original PNG bytes -> MUST FAIL.
      const mutatedProbe = verifyDirectPairedProbeResponse({
        probeId: 'smoke-mutated-404-png-leak',
        alias: 'file:shortest-photo',
        jiaStatus: 200,
        jiaBytes: new Uint8Array(0),
        expectation: {
          kind: 'binary',
          expectedBytes: shortestPng.bytes,
          expectedSha256: shortestPng.sha256,
          expectedMediaMagic: 'png',
        },
        yiStatus: 404,
        yiBytes: shortestPng.content,
        yiCacheControl: 'no-store',
        yiCacheObservation: observedMiss,
      })
      expect(mutatedProbe.ok).toBe(false)
      expect(mutatedProbe.probe.bytesLeaked).toBe(shortestPng.bytes)

      // Final observed-scope network audit (HTTP + WebSocket) included in pass/fail verdict.
      const audit = auditor.getAudit()
      expect(audit.totalRequests).toBeGreaterThan(0)
      const finalAuditVerdict = evaluateFinalNetworkAudit({
        audit,
        scope: SMOKE_NETWORK_OBSERVATION_SCOPE,
        stepId: 'smoke_final_network_audit',
      })
      expect(finalAuditVerdict.ok).toBe(true)
      expect(finalAuditVerdict.issue).toBeNull()

      // Build and validate sanitized G09Report + Markdown rendering.
      const results: G09AcResult[] = G09_IN_SCOPE_ACS.map((ac) => ({
        ac,
        status: 'pass',
        attribution: ac === 'AC07' || ac === 'AC08' ? 'author_self_test' : 'codex_blackbox_cross_review',
        checksPassed: 1,
        checksFailed: 0,
        summary: `${ac} smoke validation passed`,
        details: [`Verified ${ac} under loopback Edge smoke context`],
        issueIds: [],
      }))

      const report = createG09Report({
        environment: {
          date: '2026-12-25',
          baseSha: 'c57d582',
          seed: DEFAULT_G02_SEED,
          os: 'Windows',
          nodeVersion: process.version,
          browserChannel: 'msedge',
          postgresVersion: 'none (smoke mode)',
          executionMode: 'smoke_edge_dual_context',
        },
        aiNetworkCallCount: audit.aiNetworkCallCount,
        outboundHosts: audit.outboundHosts,
        networkObservationScope: SMOKE_NETWORK_OBSERVATION_SCOPE,
        results,
        issues: [],
      })

      const markdown = formatG09ReportMarkdown(report)
      expect(assertReportSanitized({ report, markdown })).toEqual({ ok: true, violations: [] })

      for (const ac of G09_IN_SCOPE_ACS) {
        expect(markdown).toContain(`| ${ac} | pass |`)
      }
      expect(markdown).toContain('AC10')
      expect(markdown).toContain('AC33–AC40')
      expect(markdown).toContain('codex_blackbox_cross_review')
      expect(markdown).toContain('playwright_page_websockets')
      expect(markdown).toContain('Unobserved Channels (NOT verified)')

      // Verify secret-leak guard catches compound JSON secrets (oldPassword/newPassword) and sanitizeDiagnosticText redacts them.
      const dirtyText = JSON.stringify({
        oldPassword: 'SYNTHETIC_A',
        newPassword: 'SYNTHETIC_B',
        cookie: '__Host-eln=synthetic-cookie',
      })
      const dirtyReport = createG09Report({
        environment: report.environment,
        aiNetworkCallCount: 0,
        outboundHosts: audit.outboundHosts,
        networkObservationScope: SMOKE_NETWORK_OBSERVATION_SCOPE,
        results: results.map((item, idx) => (idx === 0 ? { ...item, summary: dirtyText } : item)),
      })
      expect(assertReportSanitized(dirtyReport).ok).toBe(false)

      const cleanedText = sanitizeDiagnosticText(dirtyText)
      expect(cleanedText).not.toContain('SYNTHETIC_A')
      expect(cleanedText).not.toContain('SYNTHETIC_B')
      const cleanedReport = createG09Report({
        environment: report.environment,
        aiNetworkCallCount: 0,
        outboundHosts: audit.outboundHosts,
        networkObservationScope: SMOKE_NETWORK_OBSERVATION_SCOPE,
        results: results.map((item, idx) => (idx === 0 ? { ...item, summary: cleanedText } : item)),
      })
      expect(assertReportSanitized(cleanedReport)).toEqual({ ok: true, violations: [] })
    } finally {
      await ctxB.close()
      await ctxA.close()
    }
  })
})
