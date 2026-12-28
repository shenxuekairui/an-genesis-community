import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { DraftInput, DraftSnapshot } from '../../../../contracts/drafts.ts'
import type * as CaptureHarnessModule from '../../../../web/src/features/capture/harness.ts'
import type {
  CaptureWorkspaceStateSnapshot,
  DraftSaveErrorCode,
  NativeCaptureKind,
} from '../../../../web/src/features/capture/types.ts'

type CaptureHarnessApi = typeof CaptureHarnessModule
type CaptureHarnessController = ReturnType<CaptureHarnessApi['mountCaptureWorkspaceHarness']>
type SerializableMountOptions = Omit<
  CaptureHarnessModule.MountCaptureWorkspaceHarnessOptions,
  'initialDraft'
>

type HarnessWindow = Window & {
  __a11Capture?: CaptureHarnessController | undefined
  __a11HarnessModule?: CaptureHarnessApi | undefined
}

const CAPTURE_HARNESS_PATH = '/src/features/capture/harness.ts'

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
] as const

const BASELINE_SECRET_MARKERS = [
  'Bearer ',
  'SECRET_',
  'LEAK_TOKEN_',
  'Authorization:',
  'x-session-token',
] as const

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table.push(c >>> 0)
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    const entry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0
    crc = entry ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function createPngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const lengthBytes = Buffer.alloc(4)
  lengthBytes.writeUInt32BE(data.byteLength, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBytes = Buffer.alloc(4)
  crcBytes.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes])
}

function createSolidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      raw[px] = rgb[0]
      raw[px + 1] = rgb[1]
      raw[px + 2] = rgb[2]
    }
  }

  const compressed = deflateSync(raw)
  return Buffer.concat([
    PNG_SIGNATURE,
    createPngChunk('IHDR', ihdr),
    createPngChunk('IDAT', compressed),
    createPngChunk('IEND', Buffer.alloc(0)),
  ])
}

function nodeSha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

async function browserSubtleSha256Hex(page: Page, buffer: Buffer): Promise<string> {
  return page.evaluate(async (bytes) => {
    if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
      throw new Error('Expected browser crypto.subtle.digest to be available')
    }
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  }, Array.from(buffer))
}

type PageGuards = {
  apiWrites: string[]
  pageErrors: string[]
  consoleMessages: string[]
  assertClean: (extraSecrets?: readonly string[]) => void
}

function attachPageGuards(page: Page): PageGuards {
  const apiWrites: string[] = []
  const pageErrors: string[] = []
  const consoleMessages: string[] = []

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
    assertClean(extraSecrets: readonly string[] = []) {
      expect(apiWrites, 'Expected zero POST/PUT/PATCH/DELETE requests to /api/*').toEqual([])
      expect(pageErrors, 'Expected zero uncaught page errors').toEqual([])
      const forbidden = [...BASELINE_SECRET_MARKERS, ...extraSecrets]
      for (const entry of consoleMessages) {
        for (const marker of forbidden) {
          if (!marker) continue
          expect(entry, `Forbidden secret/token marker leaked to console: ${entry}`).not.toContain(
            marker,
          )
        }
      }
    },
  }
}

async function unmountCaptureHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as HarnessWindow
    if (win.__a11Capture) {
      win.__a11Capture.unmount()
      win.__a11Capture = undefined
    }
  })
}

async function remountCaptureHarness(
  page: Page,
  options: SerializableMountOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const win = window as HarnessWindow
      if (win.__a11Capture) {
        win.__a11Capture.unmount()
        win.__a11Capture = undefined
      }
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as CaptureHarnessApi
      win.__a11HarnessModule = mod
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      win.__a11Capture = mod.mountCaptureWorkspaceHarness(freshRoot, opts)
    },
    { modulePath: CAPTURE_HARNESS_PATH, opts: options },
  )
  await expect(page.locator('[data-workspace-state]')).toBeVisible()
}

async function mountCaptureHarness(
  page: Page,
  options: SerializableMountOptions = {},
): Promise<PageGuards> {
  const guards = attachPageGuards(page)
  await page.goto('/')
  await remountCaptureHarness(page, options)
  return guards
}

type SerializedHarnessLog = {
  saves: Array<{
    input: DraftInput
    aborted: boolean
  }>
  preparedFiles: Array<{
    draftId: string
    files: Array<{
      localFileId: string
      uiItemId: string
      position: number
      name: string
      bytes: number
      mediaType: string
      sha256: string
      origin: string
      subtleSha256: string
    }>
  }>
  retries: Array<{ draftId: string; version: number }>
  cancels: Array<{ draftId: string; version: number }>
  acceptedSnapshots: DraftSnapshot[]
  nativeCameraRequests: Array<{ mode: 'append' } | { mode: 'retake'; targetId: string }>
  nativeAlbumRequests: number
  nativeFilesRequests: number
  logouts: string[]
  sessionExpiredCount: number
  conflictInspections: DraftSnapshot[]
  activeSubscribers: number
  unsubscribeCount: number
}

async function readHarnessLog(page: Page): Promise<SerializedHarnessLog> {
  return page.evaluate(async () => {
    const handle = (window as HarnessWindow).__a11Capture
    if (!handle) throw new Error('Missing window.__a11Capture handle')
    const raw = handle.getLog()

    const subtleHex = async (file: File): Promise<string> => {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer())
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    }

    const preparedFiles = await Promise.all(
      raw.preparedFiles.map(async (batch) => ({
        draftId: batch.draftId,
        files: await Promise.all(
          batch.files.map(async (entry) => ({
            localFileId: entry.localFileId,
            uiItemId: entry.uiItemId,
            position: entry.position,
            name: entry.name,
            bytes: entry.bytes,
            mediaType: entry.mediaType,
            sha256: entry.sha256,
            origin: entry.origin,
            subtleSha256: await subtleHex(entry.file),
          })),
        ),
      })),
    )

    return {
      saves: JSON.parse(JSON.stringify(raw.saves)) as SerializedHarnessLog['saves'],
      preparedFiles,
      retries: [...raw.retries],
      cancels: [...raw.cancels],
      acceptedSnapshots: JSON.parse(
        JSON.stringify(raw.acceptedSnapshots),
      ) as DraftSnapshot[],
      nativeCameraRequests: JSON.parse(
        JSON.stringify(raw.nativeCameraRequests),
      ) as SerializedHarnessLog['nativeCameraRequests'],
      nativeAlbumRequests: raw.nativeAlbumRequests,
      nativeFilesRequests: raw.nativeFilesRequests,
      logouts: [...raw.logouts],
      sessionExpiredCount: raw.sessionExpiredCount,
      conflictInspections: JSON.parse(
        JSON.stringify(raw.conflictInspections),
      ) as DraftSnapshot[],
      activeSubscribers: raw.activeSubscribers,
      unsubscribeCount: raw.unsubscribeCount,
    }
  })
}

async function readHarnessState(page: Page): Promise<CaptureWorkspaceStateSnapshot> {
  return page.evaluate(() => {
    const handle = (window as HarnessWindow).__a11Capture
    if (!handle) throw new Error('Missing window.__a11Capture handle')
    return JSON.parse(JSON.stringify(handle.getState())) as CaptureWorkspaceStateSnapshot
  })
}

async function expectNoHorizontalOverflow(page: Page, viewportWidth: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(viewportWidth)
}

async function inspectButtonsAndInputs(
  page: Page,
  scopeSelector?: string,
): Promise<{ failures: string[]; buttonCount: number; inputCount: number }> {
  return page.evaluate(
    ({ selector }) => {
      const root: ParentNode = selector
        ? (document.querySelector(selector) ?? document)
        : document
      const failures: string[] = []
      let buttonCount = 0
      let inputCount = 0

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
        buttonCount += 1
        const label =
          btn.getAttribute('aria-label') ?? btn.textContent?.trim().replace(/\s+/g, ' ') ?? ''
        const rect = btn.getBoundingClientRect()
        if (rect.height < 43.5) {
          failures.push(`button "${label}" height=${rect.height.toFixed(1)}px (< 44px)`)
        }
      }

      for (const field of Array.from(
        root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
      )) {
        if (field instanceof HTMLInputElement && field.type === 'file') continue
        if (!isVisible(field)) continue
        inputCount += 1
        const fontSize = parseFloat(window.getComputedStyle(field).fontSize)
        if (Number.isNaN(fontSize) || fontSize < 16) {
          failures.push(
            `${field.tagName.toLowerCase()}[type=${field.getAttribute('type') ?? 'textarea'}] fontSize=${fontSize}px (< 16px)`,
          )
        }
      }

      return { failures, buttonCount, inputCount }
    },
    { selector: scopeSelector },
  )
}

async function expectRenderedImageDimensions(
  img: Locator,
  expectedWidth: number,
  expectedHeight: number,
): Promise<void> {
  await expect(img).toBeVisible()
  await expect(img).toHaveAttribute('src', /^blob:/)
  await expect
    .poll(() =>
      img.evaluate((el) => {
        if (!(el instanceof HTMLImageElement)) {
          return { complete: false, naturalWidth: 0, naturalHeight: 0 }
        }
        return {
          complete: el.complete,
          naturalWidth: el.naturalWidth,
          naturalHeight: el.naturalHeight,
        }
      }),
    )
    .toEqual({
      complete: true,
      naturalWidth: expectedWidth,
      naturalHeight: expectedHeight,
    })
}

test.describe('A11 responsive layout, touch targets, and input font-size across 4 viewports', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`Workbench, CaptureDraftWorkspace + CapturePreview, and LogoutSplitDialog at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const guards = await mountCaptureHarness(page, {
        scenario: 'signed-in',
        unsyncedCount: 2,
      })

      try {
        const viewportIssues: string[] = []
        const recordAudit = (
          label: string,
          result: { failures: string[]; buttonCount: number; inputCount: number },
          minButtons?: number,
          minInputs?: number,
        ) => {
          if (minButtons !== undefined && result.buttonCount < minButtons) {
            viewportIssues.push(`${label}: buttonCount=${result.buttonCount} (< ${minButtons})`)
          }
          if (minInputs !== undefined && result.inputCount < minInputs) {
            viewportIssues.push(`${label}: inputCount=${result.inputCount} (< ${minInputs})`)
          }
          for (const item of result.failures) {
            viewportIssues.push(`${label}: ${item}`)
          }
        }

        // 1. Workbench
        await expect(page.locator('[data-workspace-state="workbench"]')).toBeVisible()
        await expect(page.getByRole('heading', { level: 1, name: '工作台' })).toBeVisible()
        await expectNoHorizontalOverflow(page, viewport.width)
        recordAudit('workbench', await inspectButtonsAndInputs(page), 6, 1)

        // 2. CaptureDraftWorkspace + CapturePreview (including external form inputs)
        await page.locator('[data-capture-action="camera"]').click()
        await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()
        await expect(page.getByRole('heading', { level: 1, name: '拍照或选图录入' })).toBeVisible()
        await page.getByRole('button', { name: '仅登记位置', exact: true }).click()
        await expect(page.getByLabel('文件或目录位置（必填）')).toBeVisible()
        await expectNoHorizontalOverflow(page, viewport.width)
        recordAudit('capture', await inspectButtonsAndInputs(page), 10, 4)

        // 3. LogoutSplitDialog (split flow with unsynced items)
        await page.locator('[data-workspace-action="logout"]').click()
        const dialog = page.locator('dialog[open]')
        await expect(dialog).toBeVisible()
        await expect(
          dialog.getByRole('heading', { level: 2, name: '退出前请处理本机未同步项' }),
        ).toBeVisible()
        await expectNoHorizontalOverflow(page, viewport.width)
        recordAudit(
          'logout-dialog',
          await inspectButtonsAndInputs(page, 'dialog[open]'),
          5,
        )

        const dialogOverflow = await dialog.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          return {
            scrollOverflow: el.scrollWidth - el.clientWidth,
            left: rect.left,
            right: rect.right,
          }
        })
        expect(dialogOverflow.scrollOverflow).toBeLessThanOrEqual(1)
        expect(dialogOverflow.left).toBeGreaterThanOrEqual(-1)
        expect(dialogOverflow.right).toBeLessThanOrEqual(viewport.width + 1)

        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)

        expect(viewportIssues).toEqual([])
      } finally {
        await unmountCaptureHarness(page)
        guards.assertClean()
      }
    })
  }
})

test.describe('A11 CaptureDraftWorkspace end-to-end real-browser flows', () => {
  test('end-to-end save with browser crypto.subtle SHA-256 parity, details.note, and receipt-only state progression', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCaptureHarness(page, { scenario: 'signed-in' })

    try {
      const pngPage1 = createSolidPng(4, 3, [18, 124, 112])
      const pngPage2 = createSolidPng(6, 2, [212, 92, 36])
      expect(pngPage1.equals(pngPage2)).toBe(false)

      const [expectedSha1, expectedSha2, subtleSha1, subtleSha2] = await Promise.all([
        Promise.resolve(nodeSha256Hex(pngPage1)),
        Promise.resolve(nodeSha256Hex(pngPage2)),
        browserSubtleSha256Hex(page, pngPage1),
        browserSubtleSha256Hex(page, pngPage2),
      ])
      expect(subtleSha1).toBe(expectedSha1)
      expect(subtleSha2).toBe(expectedSha2)
      expect(subtleSha1).not.toBe(subtleSha2)

      // Open Capture from Workbench
      await page.locator('[data-capture-action="camera"]').click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()

      const draftText = '催化剂批次 L18，65°C 反应 40 min，双页同名板图与 NMR 位置登记。'
      await page.getByLabel('文字说明或粘贴内容').fill(draftText)

      // Attach 2 real synthetic PNGs with identical filename but different content
      const fileInput = page.getByTestId('capture-files-input')
      await fileInput.setInputFiles([
        { name: 'plate-scan.png', mimeType: 'image/png', buffer: pngPage1 },
      ])
      await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()
      await fileInput.setInputFiles([
        { name: 'plate-scan.png', mimeType: 'image/png', buffer: pngPage2 },
      ])
      await expect(page.getByText('待录入清单（共 2 项）')).toBeVisible()
      await expect(page.getByText('同名文件（独立保留）')).toHaveCount(2)

      const itemCards = page.locator('li[data-capture-item-id]')
      await expectRenderedImageDimensions(itemCards.nth(0).locator('img'), 4, 3)
      await expectRenderedImageDimensions(itemCards.nth(1).locator('img'), 6, 2)

      // Register external reference with device and note
      await page.getByRole('button', { name: '仅登记位置', exact: true }).click()
      await page.getByLabel('文件或目录位置（必填）').fill('NMR_L18/1/fid')
      await page.getByLabel('所在设备或存储名（可选）').fill('核磁工作站 B2')
      await page.getByLabel('补充说明（可选）').fill('原始 FID 谱图目录，保留在仪器端')
      await page.getByRole('button', { name: '添加位置引用', exact: true }).click()

      await expect(page.getByText('待录入清单（共 3 项）')).toBeVisible()
      await expect(page.getByText('托管 2 · 仅位置 1')).toBeVisible()

      // Hold next save and submit — must NEVER claim local/synced before receipt
      await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.holdNextSave()
      })

      await page.getByRole('button', { name: '保存草稿', exact: true }).click()

      await expect
        .poll(async () => (await readHarnessLog(page)).saves.length)
        .toBe(1)

      await expect(page.locator('[data-workspace-state="capture"]')).toHaveAttribute(
        'data-operation-phase',
        'saving',
      )
      await expect(page.getByTestId('capture-operation-progress')).toBeVisible()

      const saveStatus = page.locator('[data-save-state]')
      await expect(saveStatus).toHaveAttribute('data-save-state', 'unsaved')
      await expect(saveStatus).toContainText('未保存')
      await expect(saveStatus).not.toContainText('仅本机')
      await expect(saveStatus).not.toContainText('已同步')

      const inFlightState = await readHarnessState(page)
      expect(inFlightState.committedVersion).toBe(0)
      expect(inFlightState.saveState).toEqual({ state: 'unsaved' })

      // Resolve held save with v1 local receipt
      const resolved = await page.evaluate((draftId) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.resolveHeldSave({
          draftId,
          version: 1,
          state: { state: 'local' },
        })
      }, inFlightState.draftId)
      expect(resolved).toBe(true)

      await expect(saveStatus).toHaveAttribute('data-save-state', 'local')
      await expect(saveStatus).toContainText('仅本机')

      const afterLocalState = await readHarnessState(page)
      expect(afterLocalState.committedVersion).toBe(1)
      expect(afterLocalState.dirtySinceCommit).toBe(false)
      expect(afterLocalState.operationPhase).toBe('idle')

      // Verify exact ordered DraftInput passed to DraftPort.save
      const logAfterSave = await readHarnessLog(page)
      expect(logAfterSave.saves).toHaveLength(1)
      const sent = logAfterSave.saves[0]!.input
      expect(sent.draftId).toBe(inFlightState.draftId)
      expect(sent.draftId).toMatch(UUID_V4_PATTERN)
      expect(sent.expectedVersion).toBe(0)
      expect(sent.text).toBe(draftText)

      expect(sent.files).toHaveLength(2)
      const [f0, f1] = sent.files
      if (!f0 || !f1) throw new Error('Expected 2 managed files in DraftInput')
      expect(f0.name).toBe('plate-scan.png')
      expect(f1.name).toBe('plate-scan.png')
      expect(f0.localFileId).toMatch(UUID_V4_PATTERN)
      expect(f1.localFileId).toMatch(UUID_V4_PATTERN)
      expect(f0.localFileId).not.toBe(f1.localFileId)
      expect(f0.bytes).toBe(pngPage1.byteLength)
      expect(f1.bytes).toBe(pngPage2.byteLength)
      expect(f0.mediaType).toBe('image/png')
      expect(f1.mediaType).toBe('image/png')
      expect(f0.sha256).toBe(subtleSha1)
      expect(f1.sha256).toBe(subtleSha2)

      // Verify preparedFiles browser File bytes also match crypto.subtle SHA-256
      expect(logAfterSave.preparedFiles).toHaveLength(1)
      const prepared = logAfterSave.preparedFiles[0]!.files
      expect(prepared.map((entry) => entry.localFileId)).toEqual([
        f0.localFileId,
        f1.localFileId,
      ])
      expect(prepared[0]!.subtleSha256).toBe(f0.sha256)
      expect(prepared[1]!.subtleSha256).toBe(f1.sha256)

      // Verify external[0].details.note with NO top-level note property
      expect(sent.external).toHaveLength(1)
      const ext0 = sent.external[0] as Record<string, unknown>
      expect(ext0).toEqual({
        kind: 'external',
        locator: 'NMR_L18/1/fid',
        device: '核磁工作站 B2',
        details: { note: '原始 FID 谱图目录，保留在仪器端' },
      })
      expect(Object.prototype.hasOwnProperty.call(ext0, 'note')).toBe(false)

      // Receipt-driven state progression via DraftPort.subscribe: syncing -> partial -> synced
      await page.evaluate((draftId) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.emitPortSnapshot({ draftId, version: 1, state: { state: 'syncing' } })
      }, inFlightState.draftId)
      await expect(saveStatus).toHaveAttribute('data-save-state', 'syncing')
      await expect(saveStatus).toContainText('同步中')
      await expect(page.getByRole('button', { name: '取消本次发送', exact: true })).toBeVisible()

      await page.evaluate((draftId) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.emitPortSnapshot({
          draftId,
          version: 1,
          state: { state: 'partial', pendingCount: 1 },
        })
      }, inFlightState.draftId)
      await expect(saveStatus).toHaveAttribute('data-save-state', 'partial')
      await expect(saveStatus).toContainText('附件待传 1 项')
      await expect(page.getByRole('button', { name: '重试同步', exact: true })).toBeVisible()

      await page.evaluate((draftId) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.emitPortSnapshot({ draftId, version: 1, state: { state: 'synced' } })
      }, inFlightState.draftId)
      await expect(saveStatus).toHaveAttribute('data-save-state', 'synced')
      await expect(saveStatus).toContainText('已同步')

      const finalLog = await readHarnessLog(page)
      expect(finalLog.acceptedSnapshots.map((s) => s.state.state)).toEqual([
        'local',
        'syncing',
        'partial',
        'synced',
      ])
    } finally {
      await unmountCaptureHarness(page)
      guards.assertClean()
    }
  })

  test('native camera cancel/return preservation and Windows clipboard PNG paste', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountCaptureHarness(page, {
      scenario: 'signed-in',
      enableNativeCallbacks: true,
    })

    try {
      const initialPng = createSolidPng(3, 3, [25, 110, 190])
      const cameraPng = createSolidPng(5, 4, [35, 165, 95])
      const pastedPng = createSolidPng(4, 5, [215, 130, 30])

      const [shaInitial, shaCamera, shaPasted] = await Promise.all([
        browserSubtleSha256Hex(page, initialPng),
        browserSubtleSha256Hex(page, cameraPng),
        browserSubtleSha256Hex(page, pastedPng),
      ])

      // Open Capture, type text, attach 1st file
      await page.locator('[data-capture-action="camera"]').click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()

      const draftText = '先写下反应体系与温度，再连续拍照与剪贴板贴图'
      const textarea = page.getByLabel('文字说明或粘贴内容')
      await textarea.fill(draftText)

      await page.getByTestId('capture-files-input').setInputFiles([
        { name: 'bench-setup.png', mimeType: 'image/png', buffer: initialPng },
      ])
      await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()

      // Trigger native camera request -> simulate cancel
      await page.getByRole('button', { name: '拍照', exact: true }).click()
      await expect(page.getByTestId('pending-native-request')).toBeVisible()

      const cancelledOk = await page.evaluate((kind: NativeCaptureKind) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.simulateNativeCameraCancel(kind)
      }, 'camera-append' as const)
      expect(cancelledOk).toBe(true)

      await expect(page.getByTestId('pending-native-request')).toHaveCount(0)
      await expect(page.getByTestId('workspace-status-notice')).toContainText(
        '已取消相机拍摄，已输入文字与原件清单保持不变',
      )
      // Duplicate cancel without an active pendingNativeRequest must be ignored
      const duplicateCancelOk = await page.evaluate((kind: NativeCaptureKind) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.simulateNativeCameraCancel(kind)
      }, 'camera-append' as const)
      expect(duplicateCancelOk).toBe(false)
      await expect(textarea).toHaveValue(draftText)
      await expect(page.locator('li[data-capture-item-id]')).toHaveCount(1)
      await expect(page.locator('li[data-capture-item-id]').nth(0)).toContainText('bench-setup.png')

      // Trigger native camera again -> simulate return with real synthetic PNG
      await page.getByRole('button', { name: '拍照', exact: true }).click()
      await expect(page.getByTestId('pending-native-request')).toBeVisible()

      const returnedOk = await page.evaluate((pngBytes) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        const file = new File([new Uint8Array(pngBytes)], 'camera-shot-1.png', {
          type: 'image/png',
        })
        return handle.simulateNativeCameraReturn([file], 'camera')
      }, Array.from(cameraPng))
      expect(returnedOk).toBe(true)

      await expect(page.getByTestId('pending-native-request')).toHaveCount(0)
      await expect(page.getByText('待录入清单（共 2 项）')).toBeVisible()
      await expect(page.locator('li[data-capture-item-id]').nth(1)).toContainText(
        'camera-shot-1.png',
      )
      await expect(page.locator('li[data-capture-item-id]').nth(1)).toContainText('相机拍摄')

      // Dispatch real ClipboardEvent with synthetic PNG
      const pasteResult = await page.evaluate((pngBytes) => {
        const target = document.querySelector('textarea')
        if (!target) throw new Error('Missing capture textarea')
        const dt = new DataTransfer()
        dt.items.add(
          new File([new Uint8Array(pngBytes)], 'win-clipboard.png', { type: 'image/png' }),
        )
        const event = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        })
        target.dispatchEvent(event)
        return {
          fileCount: event.clipboardData?.files.length ?? 0,
          defaultPrevented: event.defaultPrevented,
        }
      }, Array.from(pastedPng))

      expect(pasteResult.fileCount).toBe(1)
      expect(pasteResult.defaultPrevented).toBe(true)

      await expect(page.getByText('待录入清单（共 3 项）')).toBeVisible()
      const cards = page.locator('li[data-capture-item-id]')
      await expect(cards.nth(0)).toContainText('bench-setup.png')
      await expect(cards.nth(1)).toContainText('camera-shot-1.png')
      await expect(cards.nth(2)).toContainText('win-clipboard.png')
      await expect(cards.nth(2)).toContainText('剪贴板粘贴')
      await expectRenderedImageDimensions(cards.nth(2).locator('img'), 4, 5)
      await expect(textarea).toHaveValue(draftText)

      // Submit and verify all 3 files saved in exact order with browser SHA-256 parity
      await page.getByRole('button', { name: '保存草稿', exact: true }).click()
      await expect(page.locator('[data-save-state="local"]')).toBeVisible()

      const log = await readHarnessLog(page)
      expect(log.nativeCameraRequests).toEqual([{ mode: 'append' }, { mode: 'append' }])
      expect(log.saves).toHaveLength(1)

      const savedFiles = log.saves[0]!.input.files
      expect(savedFiles).toHaveLength(3)
      expect(savedFiles.map((f) => f.name)).toEqual([
        'bench-setup.png',
        'camera-shot-1.png',
        'win-clipboard.png',
      ])
      expect(savedFiles.map((f) => f.sha256)).toEqual([shaInitial, shaCamera, shaPasted])
      expect(new Set(savedFiles.map((f) => f.localFileId)).size).toBe(3)

      const prepared = log.preparedFiles[0]!.files
      expect(prepared.map((f) => f.origin)).toEqual(['file', 'camera', 'paste'])
      expect(prepared.map((f) => f.subtleSha256)).toEqual([shaInitial, shaCamera, shaPasted])
    } finally {
      await unmountCaptureHarness(page)
      guards.assertClean()
    }
  })

  test('write-full LOCAL_QUOTA preservation, Retry localFileId reuse, and cancel mid-save abort/cancel', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCaptureHarness(page, { scenario: 'signed-in' })
    const rawSecretDetail = 'SECRET_SQLITE_QUOTA_PATH_4091'
    const rawBearerSecret = 'Bearer LEAK_TOKEN_A11_QUOTA'

    try {
      const samplePng = createSolidPng(4, 4, [150, 60, 175])
      const expectedSha = await browserSubtleSha256Hex(page, samplePng)

      await page.locator('[data-capture-action="file"]').click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()

      const initialText = '写满配额保护测试：本机磁盘不足时不得丢失正文、原件与位置引用'
      const textarea = page.getByLabel('文字说明或粘贴内容')
      await textarea.fill(initialText)

      await page.getByTestId('capture-files-input').setInputFiles([
        { name: 'quota-guard.png', mimeType: 'image/png', buffer: samplePng },
      ])
      await page.getByRole('button', { name: '仅登记位置', exact: true }).click()
      await page.getByLabel('文件或目录位置（必填）').fill('LCMS_Batch09/run02.raw')
      await page.getByLabel('补充说明（可选）').fill('液质原始数据目录')
      await page.getByRole('button', { name: '添加位置引用', exact: true }).click()

      // Inject LOCAL_QUOTA with raw secret details that MUST NOT echo into UI or console
      await page.evaluate(
        ({ code, rawSecret, bearer }) => {
          const handle = (window as HarnessWindow).__a11Capture
          if (!handle) throw new Error('Missing handle')
          handle.injectNextSaveError(code, { rawPath: rawSecret, auth: bearer })
        },
        {
          code: 'LOCAL_QUOTA' as DraftSaveErrorCode,
          rawSecret: rawSecretDetail,
          bearer: rawBearerSecret,
        },
      )

      await page.getByRole('button', { name: '保存草稿', exact: true }).click()

      const saveStatus = page.locator('[data-save-state]')
      await expect(saveStatus).toHaveAttribute('data-save-state', 'failed')
      await expect(saveStatus).toHaveAttribute('role', 'alert')
      await expect(saveStatus).not.toContainText('仅本机')
      await expect(saveStatus).not.toContainText('已同步')

      const actionError = page.getByTestId('workspace-action-error')
      await expect(actionError).toBeVisible()
      await expect(actionError).toHaveAttribute('role', 'alert')
      await expect(actionError).toContainText('本机存储空间不足')

      const pageBodyText = await page.evaluate(() => document.body.innerText)
      expect(pageBodyText).not.toContain(rawSecretDetail)
      expect(pageBodyText).not.toContain(rawBearerSecret)
      expect(pageBodyText).not.toContain('LOCAL_QUOTA')

      // Verify 100% of text + file + external ref preserved
      await expect(textarea).toHaveValue(initialText)
      await expect(page.getByText('待录入清单（共 2 项）')).toBeVisible()
      await expect(page.getByText('quota-guard.png', { exact: true })).toBeVisible()
      await expect(page.getByText('LCMS_Batch09/run02.raw', { exact: true })).toBeVisible()

      const stateAfterFail = await readHarnessState(page)
      expect(stateAfterFail.committedVersion).toBe(0)
      expect(stateAfterFail.saveState).toEqual({
        state: 'failed',
        code: 'LOCAL_QUOTA',
        localCopy: false,
      })

      // Click Retry -> succeeds with exact same localFileId and expectedVersion: 0
      await page.locator('[data-workspace-action="retry-alert"]').click()
      await expect(saveStatus).toHaveAttribute('data-save-state', 'local')
      await expect(saveStatus).toContainText('仅本机')

      const logAfterRetry = await readHarnessLog(page)
      expect(logAfterRetry.saves).toHaveLength(2)
      const save1 = logAfterRetry.saves[0]!.input
      const save2 = logAfterRetry.saves[1]!.input
      expect(save1.expectedVersion).toBe(0)
      expect(save2.expectedVersion).toBe(0)
      expect(save2.draftId).toBe(save1.draftId)
      expect(save2.files[0]!.localFileId).toBe(save1.files[0]!.localFileId)
      expect(save2.files[0]!.sha256).toBe(expectedSha)
      expect(save2.external[0]).toEqual({
        kind: 'external',
        locator: 'LCMS_Batch09/run02.raw',
        details: { note: '液质原始数据目录' },
      })

      // Now edit text, hold next save, submit, and cancel mid-save
      const editedText = `${initialText} —— 二次补充现象观察`
      await textarea.fill(editedText)

      await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.holdNextSave()
      })

      await page.getByRole('button', { name: '保存草稿', exact: true }).click()
      await expect
        .poll(async () => (await readHarnessLog(page)).saves.length)
        .toBe(3)
      await expect(page.locator('[data-workspace-state="capture"]')).toHaveAttribute(
        'data-operation-phase',
        'saving',
      )

      // Click cancel button while saving -> aborts AbortSignal without cancelling earlier settled v1
      await page.getByRole('button', { name: '停止本次保存', exact: true }).click()
      await expect(page.locator('[data-workspace-state="capture"]')).toHaveAttribute(
        'data-operation-phase',
        'idle',
      )
      await expect(page.getByTestId('workspace-status-notice')).toContainText(
        '已取消本次保存，原输入与原件清单已完整保留',
      )

      const logAfterMidSaveCancel = await readHarnessLog(page)
      expect(logAfterMidSaveCancel.saves[2]!.aborted).toBe(true)
      expect(logAfterMidSaveCancel.saves[2]!.input.expectedVersion).toBe(1)
      expect(logAfterMidSaveCancel.cancels).toEqual([])

      // Edited text + file + external ref remain 100% intact after mid-save abort
      await expect(textarea).toHaveValue(editedText)
      await expect(page.getByText('待录入清单（共 2 项）')).toBeVisible()
      await expect(page.getByText('quota-guard.png', { exact: true })).toBeVisible()
      await expect(page.getByText('LCMS_Batch09/run02.raw', { exact: true })).toBeVisible()

      // Transition committed v1 to syncing -> clicking 取消本次发送 invokes draftPort.cancel(draftId, 1)
      await page.evaluate((draftId) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.emitPortSnapshot({ draftId, version: 1, state: { state: 'syncing' } })
      }, save1.draftId)
      await expect(saveStatus).toHaveAttribute('data-save-state', 'syncing')
      await page.getByRole('button', { name: '取消本次发送', exact: true }).click()
      await expect(saveStatus).toHaveAttribute('data-save-state', 'local')

      const logAfterSyncCancel = await readHarnessLog(page)
      expect(logAfterSyncCancel.cancels).toEqual([{ draftId: save1.draftId, version: 1 }])

      // Edited text + file + external ref STILL remain 100% intact (originals never deleted)
      await expect(textarea).toHaveValue(editedText)
      await expect(page.getByText('待录入清单（共 2 项）')).toBeVisible()
      await expect(page.getByText('quota-guard.png', { exact: true })).toBeVisible()
      await expect(page.getByText('LCMS_Batch09/run02.raw', { exact: true })).toBeVisible()
    } finally {
      await unmountCaptureHarness(page)
      guards.assertClean([rawSecretDetail, rawBearerSecret])
    }
  })

  test('late receipt suppression and synchronous session switch isolation (A -> B and signed-out)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCaptureHarness(page, { scenario: 'signed-in' })
    const accountAText = 'SECRET_ACCOUNT_A_机密催化配方_9981'

    try {
      const accountAPng = createSolidPng(3, 4, [180, 45, 75])

      // In Account A, open capture, enter text + file, hold save, submit
      await page.locator('[data-capture-action="manual"]').click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()

      await page.getByLabel('文字说明或粘贴内容').fill(accountAText)
      await page.getByTestId('capture-files-input').setInputFiles([
        { name: 'account-a-gel.png', mimeType: 'image/png', buffer: accountAPng },
      ])
      await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()

      const accountADraftId = (await readHarnessState(page)).draftId

      await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.holdNextSave()
      })
      await page.getByRole('button', { name: '保存草稿', exact: true }).click()

      await expect
        .poll(async () => (await readHarnessLog(page)).saves.length)
        .toBe(1)
      await expect(page.locator('[data-workspace-state="capture"]')).toHaveAttribute(
        'data-operation-phase',
        'saving',
      )

      // Synchronously switch to Account B while Account A's save is still in-flight
      await page.evaluate(() => {
        const win = window as HarnessWindow
        if (!win.__a11Capture || !win.__a11HarnessModule) {
          throw new Error('Missing A11 harness handles')
        }
        win.__a11Capture.switchSession(win.__a11HarnessModule.HARNESS_SESSION_B)
      })

      // Account B immediately shows clean empty Workbench (zero Account A text/files/errors)
      await expect(page.locator('[data-workspace-state="workbench"]')).toBeVisible()
      await expect(page.getByTestId('workspace-utility-bar')).toContainText('bbbbbbbb')

      const workbenchTextB = await page.evaluate(() => document.body.innerText)
      expect(workbenchTextB).not.toContain(accountAText)
      expect(workbenchTextB).not.toContain('account-a-gel.png')
      expect(workbenchTextB).not.toContain('未保存草稿')

      const stateB = await readHarnessState(page)
      expect(stateB.draftId).not.toBe(accountADraftId)
      expect(stateB.hasDraftContent).toBe(false)
      expect(stateB.committedVersion).toBe(0)
      expect(stateB.saveState).toEqual({ state: 'unsaved' })

      const logAfterSwitch = await readHarnessLog(page)
      expect(logAfterSwitch.saves[0]!.aborted).toBe(true)
      expect(logAfterSwitch.unsubscribeCount).toBeGreaterThanOrEqual(1)
      expect(logAfterSwitch.activeSubscribers).toBe(1)

      // Attempt to resolve Account A's held save AND emit late port snapshots for Account A
      await page.evaluate((staleDraftId) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.resolveHeldSave({
          draftId: staleDraftId,
          version: 1,
          state: { state: 'synced' },
        })
        handle.emitPortSnapshot({
          draftId: staleDraftId,
          version: 1,
          state: { state: 'synced' },
        })
        handle.emitPortSnapshot({
          draftId: staleDraftId,
          version: 2,
          state: { state: 'failed', code: 'SESSION_EXPIRED', localCopy: false },
        })
      }, accountADraftId)

      // Verify Account B remains 100% unpolluted (both in Workbench and upon opening Capture)
      await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible()
      const stateBAfterLate = await readHarnessState(page)
      expect(stateBAfterLate.draftId).toBe(stateB.draftId)
      expect(stateBAfterLate.saveState).toEqual({ state: 'unsaved' })
      expect(stateBAfterLate.sessionLocked).toBe(false)
      expect(stateBAfterLate.hasDraftContent).toBe(false)

      await page.locator('[data-capture-action="manual"]').click()
      await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue('')
      await expect(page.getByText('待录入清单（共 0 项）')).toBeVisible()

      const logAfterLate = await readHarnessLog(page)
      expect(logAfterLate.acceptedSnapshots).toEqual([])
      expect(logAfterLate.sessionExpiredCount).toBe(0)

      // Switch to signed-out (null) -> AccountView renders cleanly with zero DraftPort subscribers
      await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.switchSession(null)
      })

      await expect(page.locator('[data-workspace-state="signed-out"]')).toBeVisible()
      await expect(
        page.getByRole('heading', { level: 1, name: '私人实验记录空间' }),
      ).toBeVisible()
      await expect(
        page.getByRole('heading', { level: 2, name: '登录私人空间' }),
      ).toBeVisible()
      await expect(page.locator('[data-capture-action]')).toHaveCount(0)
      await expect(page.getByRole('button', { name: '保存草稿' })).toHaveCount(0)

      const signedOutLog = await readHarnessLog(page)
      expect(signedOutLog.activeSubscribers).toBe(0)
    } finally {
      await unmountCaptureHarness(page)
      guards.assertClean([accountAText])
    }
  })

  test('return-to-context focus restoration with cross-width fallback, pending draft reopen, LogoutSplitDialog split flow, and discard Dialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const guards = await mountCaptureHarness(page, {
      scenario: 'signed-in',
      unsyncedCount: 0,
    })

    try {
      const keepPng = createSolidPng(3, 3, [50, 145, 130])
      const draftText = '返回工作台后必须保留的草稿记录 E-019'

      // 1. From Workbench click capture entry -> enter text + file -> click Cancel in Capture
      const cameraTrigger = page.locator('[data-capture-action="camera"]')
      await cameraTrigger.click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()

      const initialDraftId = (await readHarnessState(page)).draftId
      await page.getByLabel('文字说明或粘贴内容').fill(draftText)
      await page.getByTestId('capture-files-input').setInputFiles([
        { name: 'focus-draft.png', mimeType: 'image/png', buffer: keepPng },
      ])
      await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()

      await page.getByRole('button', { name: '取消', exact: true }).click()

      // Returns to Workbench with draft preserved, focus restored to trigger button, and pending card visible
      await expect(page.locator('[data-workspace-state="workbench"]')).toBeVisible()
      await expect
        .poll(() =>
          page.evaluate(
            () => document.activeElement?.getAttribute('data-capture-action') ?? null,
          ),
        )
        .toBe('camera')

      const stateAfterCancel = await readHarnessState(page)
      expect(stateAfterCancel.draftId).toBe(initialDraftId)
      expect(stateAfterCancel.hasDraftContent).toBe(true)
      expect(stateAfterCancel.effectiveUnsyncedCount).toBe(1)

      const pendingCardBtn = page.getByRole('button', { name: '继续编辑：未保存草稿' })
      await expect(pendingCardBtn).toBeVisible()

      // 2. Cross-width focus fallback: open via desktop CTA at 1366px, resize to 390px, return to Workbench
      await page.locator('[data-eln-desktop-create="true"]').click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByRole('button', { name: '返回工作台', exact: true }).click()

      await expect(page.locator('[data-workspace-state="workbench"]')).toBeVisible()
      await expect
        .poll(() =>
          page.evaluate(() => {
            const active = document.activeElement
            if (!(active instanceof HTMLElement) || active === document.body) {
              return { isBody: true, mobileAdd: false, visible: false }
            }
            const rect = active.getBoundingClientRect()
            return {
              isBody: false,
              mobileAdd: active.getAttribute('data-eln-mobile-add') === 'true',
              visible: rect.width > 0 && rect.height > 0,
            }
          }),
        )
        .toEqual({ isBody: false, mobileAdd: true, visible: true })

      // Restore desktop width and click pending draft card -> reopens exact draft
      await page.setViewportSize({ width: 1366, height: 900 })
      await expect(pendingCardBtn).toBeVisible()
      await pendingCardBtn.click()

      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()
      await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue(draftText)
      await expect(page.getByText('focus-draft.png')).toBeVisible()
      expect((await readHarnessState(page)).draftId).toBe(initialDraftId)

      // 3. Return to Workbench, click 退出登录 -> LogoutSplitDialog opens in split flow (unsyncedCount >= 1)
      await page.getByRole('button', { name: '返回工作台', exact: true }).click()
      await expect(page.locator('[data-workspace-state="workbench"]')).toBeVisible()

      await page.locator('[data-workspace-action="logout"]').click()
      const logoutDialog = page.locator('dialog[open]')
      await expect(logoutDialog).toBeVisible()
      await expect(
        logoutDialog.getByRole('heading', { level: 2, name: '退出前请处理本机未同步项' }),
      ).toBeVisible()
      await expect(logoutDialog).toContainText('当前设备有 1 项未同步草稿或待传原件')

      // Test "先去同步" returning to capture
      await logoutDialog.getByRole('button', { name: '先去同步', exact: true }).click()
      await expect(logoutDialog).toHaveCount(0)
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()
      await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue(draftText)

      // 4. Test 2-step "清空本机未传项并退出" with Escape reset
      await page.locator('[data-workspace-action="logout"]').click()
      await expect(logoutDialog).toBeVisible()
      await logoutDialog.getByRole('button', { name: '清空本机未传项并退出', exact: true }).click()
      await expect(
        logoutDialog.getByRole('heading', { level: 2, name: '二次确认：清空本机未传项并退出' }),
      ).toBeVisible()
      await expect(
        logoutDialog.getByRole('button', { name: '确认清空并退出', exact: true }),
      ).toBeVisible()

      // Press Escape on Step 2 -> closes dialog without clearing or logging out, and resets to Step 1
      await page.keyboard.press('Escape')
      await expect(logoutDialog).toHaveCount(0)
      await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue(draftText)
      expect((await readHarnessLog(page)).logouts).toEqual([])

      // Reopen LogoutSplitDialog to confirm Step 2 reset cleanly back to Step 1
      await page.locator('[data-workspace-action="logout"]').click()
      await expect(
        logoutDialog.getByRole('heading', { level: 2, name: '退出前请处理本机未同步项' }),
      ).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(logoutDialog).toHaveCount(0)

      // 5. Explicit "清空当前草稿" <Dialog>: Escape keeps draft; Confirm resets cleanly
      await page.getByRole('button', { name: '清空当前草稿', exact: true }).click()
      const discardDialog = page.locator('dialog[open]')
      await expect(discardDialog).toBeVisible()
      await expect(
        discardDialog.getByRole('heading', { level: 2, name: '确认清空当前草稿？' }),
      ).toBeVisible()
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? ''))
        .toBe('继续编辑')

      // Escape preserves draft
      await page.keyboard.press('Escape')
      await expect(discardDialog).toHaveCount(0)
      await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue(draftText)
      await expect(page.getByText('focus-draft.png')).toBeVisible()
      expect((await readHarnessState(page)).draftId).toBe(initialDraftId)

      // Reopen and confirm discard -> clean reset with fresh draftId
      await page.getByRole('button', { name: '清空当前草稿', exact: true }).click()
      await expect(discardDialog).toBeVisible()
      await discardDialog.getByRole('button', { name: '确认清空', exact: true }).click()
      await expect(discardDialog).toHaveCount(0)

      await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue('')
      await expect(page.getByText('待录入清单（共 0 项）')).toBeVisible()
      await expect(page.getByTestId('workspace-status-notice')).toContainText(
        '已清空当前草稿并新建空白草稿',
      )

      const resetState = await readHarnessState(page)
      expect(resetState.draftId).not.toBe(initialDraftId)
      expect(resetState.draftId).toMatch(UUID_V4_PATTERN)
      expect(resetState.hasDraftContent).toBe(false)
      expect(resetState.effectiveUnsyncedCount).toBe(0)
    } finally {
      await unmountCaptureHarness(page)
      guards.assertClean()
    }
  })

  test('REQ-A11-01 real-browser port recovery (null -> port) preserves draft order & draftId for retry, and native requestSeq blocks late cancel/return', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const guards = await mountCaptureHarness(page, {
      scenario: 'no-port',
      enableNativeCallbacks: true,
    })

    try {
      const png1 = createSolidPng(3, 3, [40, 120, 180])
      const png2 = createSolidPng(4, 3, [190, 95, 45])
      const [sha1, sha2] = await Promise.all([
        browserSubtleSha256Hex(page, png1),
        browserSubtleSha256Hex(page, png2),
      ])

      await page.locator('[data-capture-action="file"]').click()
      await expect(page.locator('[data-workspace-state="capture"]')).toBeVisible()
      await expect(page.getByTestId('no-draft-port-notice')).toBeVisible()

      const draftText = '端口恢复保活实测：无端口期间录入的正文与双图顺序必须完整保留'
      const textarea = page.getByLabel('文字说明或粘贴内容')
      await textarea.fill(draftText)

      await page.getByTestId('capture-files-input').setInputFiles([
        { name: 'first-page.png', mimeType: 'image/png', buffer: png1 },
        { name: 'second-page.png', mimeType: 'image/png', buffer: png2 },
      ])
      await expect(page.getByText('待录入清单（共 2 项）')).toBeVisible()

      // Attempt save while port is null -> fails honestly without losing draft
      await page.getByRole('button', { name: '保存草稿', exact: true }).click()
      await expect(page.locator('[data-save-state="failed"]')).toBeVisible()
      const draftIdBeforeRecovery = (await readHarnessState(page)).draftId

      // Recover DraftPort within SAME account & generation
      await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        handle.setNullPort(false)
      })

      await expect(page.getByTestId('no-draft-port-notice')).toHaveCount(0)
      await expect(page.getByTestId('workspace-status-notice')).toContainText('端口已恢复')
      await expect(textarea).toHaveValue(draftText)
      await expect(page.locator('li[data-capture-item-id]')).toHaveCount(2)
      await expect(page.locator('li[data-capture-item-id]').nth(0)).toContainText('first-page.png')
      await expect(page.locator('li[data-capture-item-id]').nth(1)).toContainText('second-page.png')
      expect((await readHarnessState(page)).draftId).toBe(draftIdBeforeRecovery)

      // Native camera requestSeq isolation: open req1, cancel req1, open req2 -> late cancel/return for req1 rejected while req2 remains active!
      await page.getByRole('button', { name: '拍照', exact: true }).click()
      const req1 = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.getPendingNativeRequest()
      })
      expect(req1?.kind).toBe('camera-append')

      const cancel1 = await page.evaluate((binding) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.simulateNativeCameraCancel('camera-append', binding ?? undefined)
      }, req1)
      expect(cancel1).toBe(true)

      await page.getByRole('button', { name: '拍照', exact: true }).click()
      const req2 = await page.evaluate(() => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.getPendingNativeRequest()
      })
      expect(req2?.requestSeq).toBe((req1?.requestSeq ?? 0) + 1)

      const staleCancel1 = await page.evaluate((binding) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.simulateNativeCameraCancel('camera-append', binding ?? undefined)
      }, req1)
      expect(staleCancel1).toBe(false)
      await expect(page.getByTestId('pending-native-request')).toBeVisible()
      expect((await readHarnessState(page)).pendingNativeRequest?.requestSeq).toBe(req2?.requestSeq)

      // Settle req2 with cancel cleanly
      const cancel2 = await page.evaluate((binding) => {
        const handle = (window as HarnessWindow).__a11Capture
        if (!handle) throw new Error('Missing handle')
        return handle.simulateNativeCameraCancel('camera-append', binding ?? undefined)
      }, req2)
      expect(cancel2).toBe(true)
      await expect(page.getByTestId('pending-native-request')).toHaveCount(0)

      // Retry save now succeeds with the exact preserved draftId and ordered SHA-256 files!
      await page.getByRole('button', { name: '重试', exact: true }).click()
      await expect(page.locator('[data-save-state="local"]')).toBeVisible()

      const log = await readHarnessLog(page)
      expect(log.saves).toHaveLength(1)
      expect(log.saves[0]!.input.draftId).toBe(draftIdBeforeRecovery)
      expect(log.saves[0]!.input.expectedVersion).toBe(0)
      expect(log.saves[0]!.input.text).toBe(draftText)
      expect(log.saves[0]!.input.files.map((f) => f.name)).toEqual([
        'first-page.png',
        'second-page.png',
      ])
      expect(log.saves[0]!.input.files.map((f) => f.sha256)).toEqual([sha1, sha2])
    } finally {
      await unmountCaptureHarness(page)
      guards.assertClean()
    }
  })
})
