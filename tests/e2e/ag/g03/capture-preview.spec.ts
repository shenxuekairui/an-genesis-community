import { deflateSync } from 'node:zlib'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type * as HarnessModule from '../../../../web/src/views/capture/harness.ts'

type HarnessApi = typeof HarnessModule
type HarnessHandle = ReturnType<HarnessApi['mountCapturePreviewHarness']>
type HarnessWindow = Window & {
  __g03?: HarnessHandle | undefined
}

const HARNESS_MODULE_PATH = '/src/views/capture/harness.ts'

const RESPONSIVE_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 900 },
  { width: 1366, height: 900 },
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
  ihdr[8] = 8 // 8-bit depth
  ihdr[9] = 2 // RGB color type
  ihdr[10] = 0 // deflate compression
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // non-interlaced

  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0 // filter type None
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

function trackApiWriteRequests(page: Page): string[] {
  const apiWrites: string[] = []
  page.on('request', (request) => {
    const method = request.method().toUpperCase()
    if (method !== 'POST' && method !== 'PUT') return
    const pathname = new URL(request.url()).pathname
    if (pathname.startsWith('/api/')) {
      apiWrites.push(`${method} ${pathname}`)
    }
  })
  return apiWrites
}

async function mountHarness(
  page: Page,
  options: HarnessModule.MountHarnessOptions = {},
): Promise<string[]> {
  const apiWrites = trackApiWriteRequests(page)
  await page.goto('/')
  await remountHarness(page, options)
  return apiWrites
}

async function remountHarness(
  page: Page,
  options: HarnessModule.MountHarnessOptions = {},
): Promise<void> {
  await page.evaluate(
    async ({ modulePath, opts }) => {
      const moduleUrl = new URL(modulePath, window.location.origin).href
      const mod = (await import(moduleUrl)) as HarnessApi
      const prev = (window as HarnessWindow).__g03
      if (prev) {
        prev.unmount()
      }
      const existing = document.getElementById('root')
      if (!existing) throw new Error('Missing #root mount container')
      const freshRoot = document.createElement('div')
      freshRoot.id = 'root'
      existing.replaceWith(freshRoot)
      ;(window as HarnessWindow).__g03 = mod.mountCapturePreviewHarness(freshRoot, opts)
    },
    { modulePath: HARNESS_MODULE_PATH, opts: options },
  )
  await expect(page.getByRole('heading', { level: 2, name: '添加到一批记录' })).toBeVisible()
}

async function expectNoHorizontalOverflow(page: Page, width: number): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(width)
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

async function getItemCardIds(page: Page): Promise<string[]> {
  return page.locator('li[data-capture-item-id]').evaluateAll((elements) =>
    elements
      .map((el) => el.getAttribute('data-capture-item-id'))
      .filter((id): id is string => id !== null),
  )
}

type SerializedSubmission = {
  text: string
  managedFiles: Array<{
    id: string
    position: number
    name: string
    bytes: number
    mediaType: string
    origin: string
    rawBytes: number[]
  }>
  externalRefs: Array<{
    id: string
    position: number
    locator: string
    device?: string | undefined
    note?: string | undefined
    fromOversizedFile: boolean
  }>
  awaitingPromptIds: string[]
  blockedHardLimitIds: string[]
}

async function readSubmissionAt(page: Page, index: number): Promise<SerializedSubmission> {
  return page.evaluate(async (submitIndex) => {
    const g03 = (window as HarnessWindow).__g03
    if (!g03) throw new Error('Missing window.__g03 harness handle')
    const payload = g03.log.submits[submitIndex]
    if (!payload) throw new Error(`Missing submission at index ${submitIndex}`)
    const managedFiles = await Promise.all(
      payload.managedFiles.map(async (entry) => ({
        id: entry.id,
        position: entry.position,
        name: entry.name,
        bytes: entry.bytes,
        mediaType: entry.mediaType,
        origin: entry.origin,
        rawBytes: Array.from(new Uint8Array(await entry.file.arrayBuffer())),
      })),
    )
    const externalRefs = payload.externalRefs.map((entry) => ({
      id: entry.id,
      position: entry.position,
      locator: entry.locator,
      ...(entry.device !== undefined ? { device: entry.device } : {}),
      ...(entry.note !== undefined ? { note: entry.note } : {}),
      fromOversizedFile: entry.fromOversizedFile,
    }))
    return {
      text: payload.text,
      managedFiles,
      externalRefs,
      awaitingPromptIds: [...payload.awaitingPromptIds],
      blockedHardLimitIds: [...payload.blockedHardLimitIds],
    }
  }, index)
}

test.describe('G03 responsive layout across 4 widths and mobile touch targets', () => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    test(`renders without horizontal overflow and meets control sizing at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const apiWrites = await mountHarness(page)

      await expectNoHorizontalOverflow(page, viewport.width)

      // Verify toolbar layout switches cleanly between 2-column mobile and 4-column tablet/desktop.
      const toolbar = page.getByRole('group', { name: '采集入口' })
      const toolButtons = toolbar.getByRole('button')
      await expect(toolButtons).toHaveCount(4)

      const firstBtnBox = await toolButtons.nth(0).boundingBox()
      const thirdBtnBox = await toolButtons.nth(2).boundingBox()
      const fourthBtnBox = await toolButtons.nth(3).boundingBox()
      if (!firstBtnBox || !thirdBtnBox || !fourthBtnBox) {
        throw new Error('Expected bounding boxes for toolbar buttons')
      }

      if (viewport.width < 700) {
        expect(thirdBtnBox.y).toBeGreaterThan(firstBtnBox.y)
      } else {
        expect(Math.abs(fourthBtnBox.y - firstBtnBox.y)).toBeLessThanOrEqual(2)
      }

      // Open external location form and verify overflow + control heights on narrow mobile.
      await toolbar.getByRole('button', { name: '仅登记位置', exact: true }).click()
      await expect(page.getByLabel('文件或目录位置（必填）')).toBeVisible()
      await expectNoHorizontalOverflow(page, viewport.width)

      if (viewport.width < 768) {
        const textInputs = page.locator('input[type="text"]:visible')
        const inputCount = await textInputs.count()
        expect(inputCount).toBeGreaterThanOrEqual(3)
        for (let i = 0; i < inputCount; i += 1) {
          const box = await textInputs.nth(i).boundingBox()
          if (!box) throw new Error(`Missing bounding box for visible text input #${i}`)
          expect(box.height).toBeGreaterThanOrEqual(44)
        }
      }

      await page.getByLabel('文件或目录位置（必填）').fill('NMR_L18/1/fid')
      await page.getByRole('button', { name: '添加位置引用', exact: true }).click()

      // Populate with a real image having a long filename to stress-test wrapping and controls.
      const samplePng = createSolidPng(2, 2, [0, 104, 93])
      await page.getByTestId('capture-album-input').setInputFiles({
        name: 'experiment_E018_reaction_plate_2026_12_23_long_filename_verification.png',
        mimeType: 'image/png',
        buffer: samplePng,
      })

      await expect(page.locator('ol > li')).toHaveCount(2)
      await expectNoHorizontalOverflow(page, viewport.width)

      if (viewport.width < 768) {
        const visibleButtons = page.locator('button:visible')
        const buttonCount = await visibleButtons.count()
        expect(buttonCount).toBeGreaterThanOrEqual(10)
        for (let i = 0; i < buttonCount; i += 1) {
          const box = await visibleButtons.nth(i).boundingBox()
          if (!box) throw new Error(`Missing bounding box for visible button #${i}`)
          expect(box.height).toBeGreaterThanOrEqual(44)
          expect(box.width).toBeGreaterThanOrEqual(44)
        }
      }

      expect(apiWrites).toEqual([])
    })
  }
})

test.describe('G03 multi-page selection, thumbnails, duplicate badge, keyboard reorder, retake, and byte equality', () => {
  test('preserves duplicate filenames, renders real PNG thumbnails, reorders via keyboard with focus preservation, retakes in place, and preserves exact original bytes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page)

    const page1Png = createSolidPng(2, 2, [220, 40, 40])
    const page2Png = createSolidPng(3, 2, [30, 160, 70])
    const retakePng = createSolidPng(4, 2, [25, 95, 210])
    const notesBuffer = Buffer.from(
      '实验批注 E-018：pH 2.5 苹果酸溶液，两页原始记录独立保留。\n',
      'utf8',
    )
    expect(page1Png.equals(page2Png)).toBe(false)
    expect(page2Png.equals(retakePng)).toBe(false)

    const draftText = '待提交草稿文字：记录原始照片与补充说明，排序与重拍均不得丢失。'
    await page.getByLabel('文字说明或粘贴内容').fill(draftText)

    // Multi-page real file selection with two same-named page.jpg PNG buffers + one notes.txt.
    await page.getByTestId('capture-album-input').setInputFiles([
      { name: 'page.jpg', mimeType: 'image/png', buffer: page1Png },
      { name: 'page.jpg', mimeType: 'image/png', buffer: page2Png },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: notesBuffer },
    ])

    await expect(page.getByText('待录入清单（共 3 项）')).toBeVisible()
    const initialIds = await getItemCardIds(page)
    expect(initialIds).toHaveLength(3)
    const [page1Id, page2Id, notesId] = initialIds
    if (!page1Id || !page2Id || !notesId) {
      throw new Error('Expected three unique capture item IDs')
    }
    expect(new Set(initialIds).size).toBe(3)

    const page1Card = page.locator(`li[data-capture-item-id="${page1Id}"]`)
    const page2Card = page.locator(`li[data-capture-item-id="${page2Id}"]`)
    const notesCard = page.locator(`li[data-capture-item-id="${notesId}"]`)

    // Real thumbnail <img> rendering with naturalWidth > 0 (exact PNG dimensions) and text fallback.
    await expectRenderedImageDimensions(page1Card.locator('img'), 2, 2)
    await expectRenderedImageDimensions(page2Card.locator('img'), 3, 2)
    await expect(notesCard.locator('img')).toHaveCount(0)
    await expect(notesCard).toContainText('文件')

    // Duplicate-name badge shown on both page.jpg cards and omitted on notes.txt.
    await expect(page1Card).toContainText('同名文件（独立保留）')
    await expect(page2Card).toContainText('同名文件（独立保留）')
    await expect(notesCard).not.toContainText('同名文件（独立保留）')

    // Keyboard 上移/下移 reordering with focus preservation across middle and boundary positions.
    const notesUpBtn = notesCard.getByRole('button', { name: /^上移/ })
    const notesDownBtn = notesCard.getByRole('button', { name: /^下移/ })

    await notesUpBtn.focus()
    await expect(notesUpBtn).toBeFocused()

    // Move notes.txt: index 2 -> 1 (middle, focus stays on 上移).
    await page.keyboard.press('Enter')
    expect(await getItemCardIds(page)).toEqual([page1Id, notesId, page2Id])
    await expect(notesUpBtn).toBeFocused()
    await expect(page.locator('p[role="status"]')).toContainText('移动至第 2 项')

    // Move notes.txt: index 1 -> 0 (hits top, 上移 disables and focus shifts to 下移).
    await page.keyboard.press('Enter')
    expect(await getItemCardIds(page)).toEqual([notesId, page1Id, page2Id])
    await expect(notesUpBtn).toBeDisabled()
    await expect(notesDownBtn).toBeFocused()

    // Move notes.txt: index 0 -> 1 via Space (middle, focus stays on 下移).
    await page.keyboard.press('Space')
    expect(await getItemCardIds(page)).toEqual([page1Id, notesId, page2Id])
    await expect(notesDownBtn).toBeFocused()

    // Move notes.txt: index 1 -> 2 (hits bottom, 下移 disables and focus shifts to 上移).
    await page.keyboard.press('Enter')
    expect(await getItemCardIds(page)).toEqual([page1Id, page2Id, notesId])
    await expect(notesDownBtn).toBeDisabled()
    await expect(notesUpBtn).toBeFocused()

    // Move notes.txt once more to index 1 so submitted order is [page1, notes, page2].
    await page.keyboard.press('Enter')
    expect(await getItemCardIds(page)).toEqual([page1Id, notesId, page2Id])
    await expect(notesUpBtn).toBeFocused()

    // Retake page2 via clicking 重拍/替换 and setting [data-testid="capture-retake-input"].
    const fileChooserPromise = page.waitForEvent('filechooser')
    await page2Card.getByRole('button', { name: /^重拍\/替换/ }).click()
    const fileChooser = await fileChooserPromise
    expect(await fileChooser.element().getAttribute('data-testid')).toBe('capture-retake-input')

    await page.getByTestId('capture-retake-input').setInputFiles({
      name: 'page-retake.png',
      mimeType: 'image/png',
      buffer: retakePng,
    })

    // Retake replaces target item in place, preserves order/ID/text, updates thumbnail and origin,
    // and clears duplicate-name badge on the remaining page.jpg.
    expect(await getItemCardIds(page)).toEqual([page1Id, notesId, page2Id])
    await expect(page2Card).toContainText('page-retake.png')
    await expect(page2Card).toContainText('文件导入')
    await expectRenderedImageDimensions(page2Card.locator('img'), 4, 2)
    await expect(page1Card).not.toContainText('同名文件（独立保留）')
    await expect(page2Card).not.toContainText('同名文件（独立保留）')
    await expect(page.getByLabel('文字说明或粘贴内容')).toHaveValue(draftText)

    // Submit and verify exact byte-for-byte equality on window.__g03.log.submits[0].managedFiles.
    await page.getByRole('button', { name: '确认录入清单', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=3,external=0')

    const submission = await readSubmissionAt(page, 0)
    expect(submission.text).toBe(draftText)
    expect(submission.externalRefs).toEqual([])
    expect(submission.awaitingPromptIds).toEqual([])
    expect(submission.blockedHardLimitIds).toEqual([])
    expect(submission.managedFiles).toHaveLength(3)

    const [m0, m1, m2] = submission.managedFiles
    if (!m0 || !m1 || !m2) {
      throw new Error('Expected three managed files in submission payload')
    }

    expect([m0.id, m1.id, m2.id]).toEqual([page1Id, notesId, page2Id])
    expect([m0.position, m1.position, m2.position]).toEqual([0, 1, 2])
    expect([m0.name, m1.name, m2.name]).toEqual(['page.jpg', 'notes.txt', 'page-retake.png'])
    expect([m0.origin, m1.origin, m2.origin]).toEqual(['album', 'album', 'file'])

    expect(m0.bytes).toBe(page1Png.byteLength)
    expect(Buffer.from(m0.rawBytes).equals(page1Png)).toBe(true)

    expect(m1.bytes).toBe(notesBuffer.byteLength)
    expect(Buffer.from(m1.rawBytes).equals(notesBuffer)).toBe(true)

    expect(m2.bytes).toBe(retakePng.byteLength)
    expect(Buffer.from(m2.rawBytes).equals(retakePng)).toBe(true)

    expect(apiWrites).toEqual([])
  })
})

test.describe('G03 Windows clipboard paste, drag-and-drop, and cancel preservation', () => {
  test('handles ClipboardEvent PNG paste, multi-file DragEvent drop, and cancel preserving text and items', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page)

    const pastedPng = createSolidPng(3, 3, [200, 140, 20])
    const droppedPng = createSolidPng(5, 2, [80, 120, 220])
    const droppedCsv = 'time_s,potential_v\n0,-1.40\n60,-1.42\n'
    const droppedCsvBytes = Buffer.from(droppedCsv, 'utf8')

    const draftText = 'Windows 剪贴板粘贴截图 + 多文件拖放实验记录'
    const textarea = page.getByLabel('文字说明或粘贴内容')
    await textarea.fill(draftText)

    // 1. Windows clipboard paste via ClipboardEvent + DataTransfer containing a PNG File.
    const pasteResult = await page.evaluate((pngBytes) => {
      const target = document.querySelector('textarea')
      if (!target) throw new Error('Missing capture textarea')
      const dt = new DataTransfer()
      dt.items.add(
        new File([new Uint8Array(pngBytes)], 'clipboard-shot.png', { type: 'image/png' }),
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

    await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()
    const pastedCard = page.locator('li[data-capture-item-id]').nth(0)
    await expect(pastedCard).toContainText('clipboard-shot.png')
    await expect(pastedCard).toContainText('剪贴板粘贴')
    await expectRenderedImageDimensions(pastedCard.locator('img'), 3, 3)
    await expect(textarea).toHaveValue(draftText)

    // 2. Multi-file drag-and-drop via DragEvent on [data-testid="capture-dropzone"].
    const dropResult = await page.evaluate(
      ({ pngBytes, csvText }) => {
        const dropzone = document.querySelector('[data-testid="capture-dropzone"]')
        if (!dropzone) throw new Error('Missing capture dropzone')
        const dt = new DataTransfer()
        dt.items.add(
          new File([new Uint8Array(pngBytes)], 'dropped-plate.png', { type: 'image/png' }),
        )
        dt.items.add(new File([csvText], 'dropped-readings.csv', { type: 'text/csv' }))

        const dragEnter = new DragEvent('dragenter', {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        })
        const dragOver = new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        })
        const drop = new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        })

        dropzone.dispatchEvent(dragEnter)
        dropzone.dispatchEvent(dragOver)
        dropzone.dispatchEvent(drop)

        return {
          fileCount: drop.dataTransfer?.files.length ?? 0,
          dragOverPrevented: dragOver.defaultPrevented,
          dropPrevented: drop.defaultPrevented,
        }
      },
      { pngBytes: Array.from(droppedPng), csvText: droppedCsv },
    )

    expect(dropResult.fileCount).toBe(2)
    expect(dropResult.dragOverPrevented).toBe(true)
    expect(dropResult.dropPrevented).toBe(true)

    await expect(page.getByText('待录入清单（共 3 项）')).toBeVisible()
    const droppedImgCard = page.locator('li[data-capture-item-id]').nth(1)
    const droppedCsvCard = page.locator('li[data-capture-item-id]').nth(2)
    await expect(droppedImgCard).toContainText('dropped-plate.png')
    await expect(droppedImgCard).toContainText('拖放导入')
    await expectRenderedImageDimensions(droppedImgCard.locator('img'), 5, 2)
    await expect(droppedCsvCard).toContainText('dropped-readings.csv')
    await expect(droppedCsvCard).toContainText('拖放导入')
    await expect(droppedCsvCard.locator('img')).toHaveCount(0)

    // 3. Cancel preserves existing draft text and all 3 items cleanly.
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText(
      `cancelled:items=3,textLen=${draftText.length}`,
    )

    // Draft UI state remains intact after cancel.
    await expect(textarea).toHaveValue(draftText)
    await expect(page.locator('li[data-capture-item-id]')).toHaveCount(3)

    const cancelSnapshot = await page.evaluate(async () => {
      const g03 = (window as HarnessWindow).__g03
      if (!g03) throw new Error('Missing window.__g03 harness handle')
      const cancelled = g03.log.cancels[0]
      if (!cancelled) throw new Error('Expected recorded cancel payload')
      const items = await Promise.all(
        cancelled.items.map(async (item) => {
          if (item.kind !== 'file') {
            return { kind: 'external' as const, name: item.locator, origin: null, rawBytes: [] }
          }
          return {
            kind: 'file' as const,
            name: item.name,
            origin: item.origin,
            rawBytes: Array.from(new Uint8Array(await item.file.arrayBuffer())),
          }
        }),
      )
      return {
        submitCount: g03.log.submits.length,
        cancelCount: g03.log.cancels.length,
        text: cancelled.text,
        items,
      }
    })

    expect(cancelSnapshot.submitCount).toBe(0)
    expect(cancelSnapshot.cancelCount).toBe(1)
    expect(cancelSnapshot.text).toBe(draftText)
    expect(cancelSnapshot.items).toHaveLength(3)

    const [c0, c1, c2] = cancelSnapshot.items
    if (!c0 || !c1 || !c2) throw new Error('Expected 3 cancelled items')
    expect(c0.name).toBe('clipboard-shot.png')
    expect(c0.origin).toBe('paste')
    expect(Buffer.from(c0.rawBytes).equals(pastedPng)).toBe(true)

    expect(c1.name).toBe('dropped-plate.png')
    expect(c1.origin).toBe('drop')
    expect(Buffer.from(c1.rawBytes).equals(droppedPng)).toBe(true)

    expect(c2.name).toBe('dropped-readings.csv')
    expect(c2.origin).toBe('drop')
    expect(Buffer.from(c2.rawBytes).equals(droppedCsvBytes)).toBe(true)

    expect(apiWrites).toEqual([])
  })
})

test.describe('G03 camera permission denied fallback and native callbacks', () => {
  test('shows alert banner and blocks native camera callback when cameraPermission is denied while other entries remain operable', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const apiWrites = await mountHarness(page, {
      cameraPermission: 'denied',
      useNativeCallbacks: true,
    })

    const alertBanner = page.getByRole('alert')
    await expect(alertBanner).toBeVisible()
    await expect(alertBanner).toContainText('相机权限已被拒绝')

    // 拍照 must NOT fire nativeCameraRequests when denied.
    await page.getByRole('button', { name: '拍照', exact: true }).click()
    await expect(page.locator('p[role="status"]')).toContainText('相机不可用或权限被拒绝')

    // 相册多选 / 选择文件 / 仅登记位置 all remain operable.
    await page.getByRole('button', { name: '相册多选', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('native-album')

    await page.getByRole('button', { name: '选择文件', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('native-files')

    await page.getByRole('button', { name: '仅登记位置', exact: true }).click()
    await page.getByLabel('文件或目录位置（必填）').fill('NMR_L18/1/fid')
    await page.getByRole('button', { name: '添加位置引用', exact: true }).click()
    await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()

    await page.getByRole('button', { name: '确认录入清单', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=0,external=1')

    const callbackLog = await page.evaluate(() => {
      const g03 = (window as HarnessWindow).__g03
      if (!g03) throw new Error('Missing window.__g03 harness handle')
      return {
        nativeCameraRequests: [...g03.log.nativeCameraRequests],
        nativeAlbumRequests: g03.log.nativeAlbumRequests,
        nativeFileRequests: g03.log.nativeFileRequests,
        submitCount: g03.log.submits.length,
      }
    })

    expect(callbackLog.nativeCameraRequests).toEqual([])
    expect(callbackLog.nativeAlbumRequests).toBe(1)
    expect(callbackLog.nativeFileRequests).toBe(1)
    expect(callbackLog.submitCount).toBe(1)

    expect(apiWrites).toEqual([])
  })

  test('fires native camera (append & retake), album, and file callbacks when cameraPermission is available', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const apiWrites = await mountHarness(page, {
      cameraPermission: 'available',
      useNativeCallbacks: true,
    })

    await expect(page.getByRole('alert')).toHaveCount(0)

    await page.getByRole('button', { name: '拍照', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('native-camera:append')

    await page.getByRole('button', { name: '相册多选', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('native-album')

    await page.getByRole('button', { name: '选择文件', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('native-files')

    // Also verify native retake callback fires with targetId when an item is retaken.
    const photoPng = createSolidPng(2, 2, [0, 104, 93])
    await page.getByTestId('capture-album-input').setInputFiles({
      name: 'native-retake-target.png',
      mimeType: 'image/png',
      buffer: photoPng,
    })
    const [targetId] = await getItemCardIds(page)
    if (!targetId) throw new Error('Expected capture item ID for native retake')

    await page
      .locator(`li[data-capture-item-id="${targetId}"]`)
      .getByRole('button', { name: /^重拍\/替换/ })
      .click()
    await expect(page.getByTestId('harness-status')).toHaveText('native-camera:retake')

    const callbackLog = await page.evaluate(() => {
      const g03 = (window as HarnessWindow).__g03
      if (!g03) throw new Error('Missing window.__g03 harness handle')
      return {
        nativeCameraRequests: [...g03.log.nativeCameraRequests],
        nativeAlbumRequests: g03.log.nativeAlbumRequests,
        nativeFileRequests: g03.log.nativeFileRequests,
      }
    })

    expect(callbackLog.nativeCameraRequests).toEqual([
      { mode: 'append' },
      { mode: 'retake', targetId },
    ])
    expect(callbackLog.nativeAlbumRequests).toBe(1)
    expect(callbackLog.nativeFileRequests).toBe(1)

    expect(apiWrites).toEqual([])
  })
})

test.describe('G03 threshold boundaries and external location registration', () => {
  test('displays real 25 MiB / 100 MiB default thresholds and enforces scaled prompt threshold (120 B) confirmation or external switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page)

    // Verify default real 25 MiB / 100 MiB threshold display.
    const dropzone = page.getByTestId('capture-dropzone')
    await expect(dropzone).toContainText('托管提示阈值 25.00 MiB')
    await expect(dropzone).toContainText('单文件上限 100.00 MiB')

    // Remount with scaled limits { promptBytes: 100, maxFileBytes: 200 }.
    await remountHarness(page, { limits: { promptBytes: 100, maxFileBytes: 200 } })
    await expect(dropzone).toContainText('托管提示阈值 100 B')
    await expect(dropzone).toContainText('单文件上限 200 B')

    const submitBtn = page.getByRole('button', { name: '确认录入清单', exact: true })
    const promptManagedBuf = Buffer.alloc(120, 0x41)
    const promptExternalBuf = Buffer.alloc(120, 0x42)

    // 1. 120 B (> promptBytes 100 B) blocks submit until clicking 仍托管上传.
    await page.getByTestId('capture-files-input').setInputFiles({
      name: 'over-prompt-managed.bin',
      mimeType: 'application/octet-stream',
      buffer: promptManagedBuf,
    })

    const [firstId] = await getItemCardIds(page)
    if (!firstId) throw new Error('Expected item ID for over-prompt-managed.bin')
    const firstCard = page.locator(`li[data-capture-item-id="${firstId}"]`)

    await expect(firstCard).toHaveAttribute('data-limit-status', 'over_prompt_threshold')
    await expect(firstCard).toContainText('超过 100 B 提示阈值')
    await expect(submitBtn).toBeDisabled()
    await expect(page.getByText('存在 1 项超过提示阈值的文件')).toBeVisible()

    const keepManagedBtn = firstCard.getByRole('button', { name: '仍托管上传', exact: true })
    await keepManagedBtn.click()
    await expect(keepManagedBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(submitBtn).toBeEnabled()

    await submitBtn.click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=1,external=0')

    const firstSubmit = await readSubmissionAt(page, 0)
    expect(firstSubmit.managedFiles).toHaveLength(1)
    expect(firstSubmit.externalRefs).toEqual([])
    expect(firstSubmit.managedFiles[0]?.name).toBe('over-prompt-managed.bin')
    expect(firstSubmit.managedFiles[0]?.bytes).toBe(120)
    expect(Buffer.from(firstSubmit.managedFiles[0]?.rawBytes ?? []).equals(promptManagedBuf)).toBe(
      true,
    )

    // 2. Second 120 B file blocks submit until clicking 改为仅登记位置.
    await page.getByTestId('capture-files-input').setInputFiles({
      name: 'over-prompt-external.bin',
      mimeType: 'application/octet-stream',
      buffer: promptExternalBuf,
    })

    const idsAfterSecond = await getItemCardIds(page)
    const secondId = idsAfterSecond[1]
    if (!secondId) throw new Error('Expected item ID for over-prompt-external.bin')
    const secondCard = page.locator(`li[data-capture-item-id="${secondId}"]`)

    await expect(secondCard).toHaveAttribute('data-limit-status', 'over_prompt_threshold')
    await expect(submitBtn).toBeDisabled()

    const switchExternalBtn = secondCard.getByRole('button', {
      name: '改为仅登记位置',
      exact: true,
    })
    await switchExternalBtn.click()
    await expect(switchExternalBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(secondCard).toContainText('已改仅登记位置')
    await expect(submitBtn).toBeEnabled()

    await submitBtn.click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=1,external=1')

    const secondSubmit = await readSubmissionAt(page, 1)
    expect(secondSubmit.managedFiles.map((entry) => entry.name)).toEqual([
      'over-prompt-managed.bin',
    ])
    expect(secondSubmit.externalRefs).toHaveLength(1)
    expect(secondSubmit.externalRefs[0]).toMatchObject({
      id: secondId,
      position: 1,
      locator: 'over-prompt-external.bin',
      fromOversizedFile: true,
    })

    expect(apiWrites).toEqual([])
  })

  test('blocks >maxFileBytes (240 B) with hard-limit alert until switched to external reference and excludes it from managedFiles', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page, {
      limits: { promptBytes: 100, maxFileBytes: 200 },
    })

    const smallOkBuf = Buffer.alloc(60, 0x33)
    const oversizedBuf = Buffer.alloc(240, 0x77)
    const submitBtn = page.getByRole('button', { name: '确认录入清单', exact: true })

    await page.getByTestId('capture-files-input').setInputFiles([
      { name: 'small-ok.bin', mimeType: 'application/octet-stream', buffer: smallOkBuf },
      { name: 'oversized-240b.raw', mimeType: 'application/octet-stream', buffer: oversizedBuf },
    ])

    const [smallId, oversizedId] = await getItemCardIds(page)
    if (!smallId || !oversizedId) {
      throw new Error('Expected item IDs for small-ok.bin and oversized-240b.raw')
    }

    const oversizedCard = page.locator(`li[data-capture-item-id="${oversizedId}"]`)
    await expect(oversizedCard).toHaveAttribute('data-limit-status', 'over_hard_limit')
    await expect(oversizedCard).toContainText('超过 200 B 硬上限')

    const hardLimitAlert = oversizedCard.getByRole('alert')
    await expect(hardLimitAlert).toBeVisible()
    await expect(hardLimitAlert).toContainText('超过托管硬上限（200 B），禁止托管上传')
    await expect(oversizedCard.getByRole('button', { name: '仍托管上传' })).toHaveCount(0)

    await expect(submitBtn).toBeDisabled()
    await expect(page.getByText(/存在 1 项超硬上限.*尚未处理/)).toBeVisible()

    // Switch oversized file to external reference.
    const switchBtn = oversizedCard.getByRole('button', { name: '改为仅登记位置', exact: true })
    await switchBtn.click()
    await expect(switchBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(oversizedCard.getByLabel('仅登记位置标识（不读取文件字节）')).toHaveValue(
      'oversized-240b.raw',
    )
    await expect(submitBtn).toBeEnabled()

    await submitBtn.click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=1,external=1')

    const submission = await readSubmissionAt(page, 0)
    expect(submission.blockedHardLimitIds).toEqual([])
    expect(submission.awaitingPromptIds).toEqual([])

    expect(submission.managedFiles).toHaveLength(1)
    expect(submission.managedFiles[0]?.name).toBe('small-ok.bin')
    expect(submission.managedFiles[0]?.bytes).toBe(60)
    expect(Buffer.from(submission.managedFiles[0]?.rawBytes ?? []).equals(smallOkBuf)).toBe(true)

    expect(submission.externalRefs).toHaveLength(1)
    expect(submission.externalRefs[0]).toMatchObject({
      id: oversizedId,
      position: 1,
      locator: 'oversized-240b.raw',
      fromOversizedFile: true,
    })

    expect(apiWrites).toEqual([])
  })

  test('external location form rejects >4096 chars without truncation and accepts NMR_L18/1/fid with zero upload requests', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page)

    const externalToggle = page.getByRole('button', { name: '仅登记位置', exact: true })
    await externalToggle.click()
    await expect(externalToggle).toHaveAttribute('aria-expanded', 'true')

    const locatorInput = page.getByLabel('文件或目录位置（必填）')
    const deviceInput = page.getByLabel('所在设备或存储名（可选）')
    const noteInput = page.getByLabel('补充说明（可选）')
    const addExternalBtn = page.getByRole('button', { name: '添加位置引用', exact: true })
    const submitBtn = page.getByRole('button', { name: '确认录入清单', exact: true })

    // 1. Reject 4097-char locator without truncation.
    const tooLongLocator = 'L'.repeat(4097)
    await locatorInput.fill(tooLongLocator)
    await addExternalBtn.click()

    const errorAlert = page.getByRole('alert')
    await expect(errorAlert).toBeVisible()
    await expect(errorAlert).toContainText('4097')
    await expect(errorAlert).toContainText('4096')
    await expect(errorAlert).toContainText('不会自动截断')
    await expect(locatorInput).toHaveAttribute('aria-invalid', 'true')
    await expect(locatorInput).toHaveValue(tooLongLocator)
    expect((await locatorInput.inputValue()).length).toBe(4097)
    await expect(page.getByText('待录入清单（共 0 项）')).toBeVisible()
    await expect(submitBtn).toBeDisabled()

    // 2. Accept NMR_L18/1/fid and submit with zero upload requests.
    await locatorInput.fill('NMR_L18/1/fid')
    await deviceInput.fill('实验室工作站 A')
    await noteInput.fill('原始谱图目录，需在原设备打开')
    await addExternalBtn.click()

    await expect(externalToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByText('待录入清单（共 1 项）')).toBeVisible()
    const externalCard = page.locator('ol > li').nth(0)
    await expect(externalCard).toContainText('NMR_L18/1/fid')
    await expect(externalCard).toContainText('仅登记位置 · 零读取')
    await expect(externalCard).toContainText('实验室工作站 A')

    await expect(submitBtn).toBeEnabled()
    await submitBtn.click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=0,external=1')

    const submission = await readSubmissionAt(page, 0)
    expect(submission.managedFiles).toEqual([])
    expect(submission.externalRefs).toHaveLength(1)
    expect(submission.externalRefs[0]).toMatchObject({
      position: 0,
      locator: 'NMR_L18/1/fid',
      device: '实验室工作站 A',
      note: '原始谱图目录，需在原设备打开',
      fromOversizedFile: false,
    })

    expect(apiWrites).toEqual([])
  })

  test('REQ-G03-01: 100/200 B limits never call URL.createObjectURL or mount <img> for 201 B 1x1 PNG switched to probe-path nor for unconfirmed 120 B PNG', async ({
    page,
  }) => {
    function createExactSize1x1Png(targetBytes: number): Buffer {
      const base = createSolidPng(1, 1, [12, 56, 59])
      const iendBytes = 12
      const withoutIend = base.subarray(0, base.byteLength - iendBytes)
      const iend = base.subarray(base.byteLength - iendBytes)
      const textChunkOverhead = 12 + 4 // length+type+crc + "pad\0"
      const padLen = targetBytes - base.byteLength - textChunkOverhead
      if (padLen < 0) {
        throw new Error(`targetBytes ${targetBytes} too small for PNG (${base.byteLength})`)
      }
      const textChunk = createPngChunk('tEXt', Buffer.from(`pad\0${'p'.repeat(padLen)}`, 'ascii'))
      const result = Buffer.concat([withoutIend, textChunk, iend])
      if (result.byteLength !== targetBytes) {
        throw new Error(`Expected ${targetBytes} B PNG, got ${result.byteLength}`)
      }
      return result
    }

    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page, {
      limits: { promptBytes: 100, maxFileBytes: 200 },
    })

    await page.evaluate(() => {
      const origCreate = URL.createObjectURL.bind(URL)
      const origRevoke = URL.revokeObjectURL.bind(URL)
      const spy = { created: 0, revoked: 0 }
      ;(window as unknown as { __g03UrlSpy?: typeof spy }).__g03UrlSpy = spy
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        spy.created += 1
        return origCreate(obj)
      }
      URL.revokeObjectURL = (url: string) => {
        spy.revoked += 1
        origRevoke(url)
      }
    })

    const png201 = createExactSize1x1Png(201)
    const png120 = createExactSize1x1Png(120)

    // 1. Over-hard-limit 201 B 1x1 PNG -> switch to external "probe-path" -> wait 400 ms -> 0 createObjectURL, 0 <img>.
    await page.getByTestId('capture-files-input').setInputFiles({
      name: 'hard-limit-201.png',
      mimeType: 'image/png',
      buffer: png201,
    })

    const [hardId] = await getItemCardIds(page)
    if (!hardId) throw new Error('Expected item ID for hard-limit-201.png')
    const hardCard = page.locator(`li[data-capture-item-id="${hardId}"]`)
    await expect(hardCard).toHaveAttribute('data-limit-status', 'over_hard_limit')
    await expect(page.locator('img')).toHaveCount(0)

    await hardCard.getByRole('button', { name: '改为仅登记位置', exact: true }).click()
    const fallbackLocatorInput = hardCard.getByLabel('仅登记位置标识（不读取文件字节）')
    await fallbackLocatorInput.fill('probe-path')

    await page.waitForTimeout(400)

    const spyAfterHardSwitch = await page.evaluate(
      () => (window as unknown as { __g03UrlSpy: { created: number; revoked: number } }).__g03UrlSpy,
    )
    expect(spyAfterHardSwitch.created).toBe(0)
    await expect(page.locator('img')).toHaveCount(0)

    await page.getByRole('button', { name: '确认录入清单', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=0,external=1')
    const firstSubmission = await readSubmissionAt(page, 0)
    expect(firstSubmission.managedFiles).toEqual([])
    expect(firstSubmission.externalRefs[0]?.locator).toBe('probe-path')

    // 2. Unconfirmed 120 B 1x1 PNG (>100 B promptBytes) must ALSO stay at 0 createObjectURL & 0 <img> until explicitly confirmed managed.
    await page.getByTestId('capture-files-input').setInputFiles({
      name: 'prompt-120.png',
      mimeType: 'image/png',
      buffer: png120,
    })

    const idsAfterPrompt = await getItemCardIds(page)
    const promptId = idsAfterPrompt[1]
    if (!promptId) throw new Error('Expected item ID for prompt-120.png')
    const promptCard = page.locator(`li[data-capture-item-id="${promptId}"]`)
    await expect(promptCard).toHaveAttribute('data-limit-status', 'over_prompt_threshold')

    await page.waitForTimeout(200)
    const spyBeforeConfirm = await page.evaluate(
      () => (window as unknown as { __g03UrlSpy: { created: number; revoked: number } }).__g03UrlSpy,
    )
    expect(spyBeforeConfirm.created).toBe(0)
    await expect(page.locator('img')).toHaveCount(0)

    // Confirm managed -> thumbnail decodes cleanly to 1x1, then switching to external revokes URL & removes <img>.
    await promptCard.getByRole('button', { name: '仍托管上传', exact: true }).click()
    await expectRenderedImageDimensions(promptCard.locator('img'), 1, 1)

    await promptCard.getByRole('button', { name: '改为仅登记位置', exact: true }).click()
    await expect(page.locator('img')).toHaveCount(0)
    const spyAfterRevoke = await page.evaluate(
      () => (window as unknown as { __g03UrlSpy: { created: number; revoked: number } }).__g03UrlSpy,
    )
    expect(spyAfterRevoke.created).toBeGreaterThan(0)
    expect(spyAfterRevoke.revoked).toBeGreaterThanOrEqual(spyAfterRevoke.created)

    expect(apiWrites).toEqual([])
  })

  test('REQ-G03-01 / REQ-G03-02: unsubmitted external form draft blocks silent submit and cancel until added or discarded', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    const apiWrites = await mountHarness(page)

    const textArea = page.getByLabel('文字说明或粘贴内容')
    await textArea.fill('保留正文的实验记录')

    const externalToggle = page.getByRole('button', { name: '仅登记位置', exact: true })
    await externalToggle.click()
    const locatorInput = page.getByLabel('文件或目录位置（必填）')
    await locatorInput.fill('NMR_L99/unsubmitted/fid')

    // Submitting with unsubmitted external draft must block & show alert + explicit discard action.
    const submitBtn = page.getByRole('button', { name: '确认录入清单', exact: true })
    await expect(submitBtn).toBeEnabled()
    await submitBtn.click()

    await expect(page.getByRole('alert')).toContainText('尚未点击「添加位置引用」')
    await expect(page.getByTestId('harness-status')).toHaveText('')
    await expect(locatorInput).toHaveValue('NMR_L99/unsubmitted/fid')

    // Clicking cancel MUST block onCancel (preventing host unmount data loss) and preserve typed input.
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('')
    await expect(page.getByRole('alert')).toContainText('尚未点击「添加位置引用」')
    await expect(locatorInput).toHaveValue('NMR_L99/unsubmitted/fid')

    // Collapsing the external form and clicking cancel must STILL block onCancel and re-open with input preserved.
    await page.getByRole('button', { name: '收起', exact: true }).click()
    await expect(externalToggle).toHaveAttribute('aria-expanded', 'false')
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toHaveText('')
    await expect(externalToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(locatorInput).toHaveValue('NMR_L99/unsubmitted/fid')

    // Explicitly discarding the pending external draft clears the form and allows cancel and submission cleanly.
    await page.getByRole('button', { name: '放弃未添加的位置草稿', exact: true }).click()
    await expect(externalToggle).toHaveAttribute('aria-expanded', 'false')

    await page.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('harness-status')).toContainText('cancelled:items=0')

    await submitBtn.click()
    await expect(page.getByTestId('harness-status')).toHaveText('submitted:managed=0,external=0')
    expect(apiWrites).toEqual([])
  })
})
