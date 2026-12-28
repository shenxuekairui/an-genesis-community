// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  CapturePreview,
  DEFAULT_CAPTURE_LIMITS,
  FALLBACK_MEDIA_TYPE,
  MAX_EXTERNAL_LOCATOR_LENGTH,
  appendExternalItem,
  buildSubmissionPayload,
  classifyFileSize,
  createFileItem,
  formatBytes,
  initialDecisionForStatus,
  reorderItems,
  replaceFileItem,
  updateFileDecision,
  validateExternalInput,
} from './index.ts'
import type {
  CameraPermissionState,
  CaptureDraftState,
  CaptureLimits,
  CaptureSubmissionPayload,
  NativeCameraRequest,
} from './index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeSizedFile(
  name: string,
  size: number,
  type = 'application/octet-stream',
  seed = 1,
): File {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) {
    bytes[i] = (seed * 31 + i * 17) % 256
  }
  return new File([bytes], name, { type })
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer())
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result))
      } else {
        reject(new Error('Expected ArrayBuffer from FileReader'))
      }
    }
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
    reader.readAsArrayBuffer(file)
  })
}

test('保存中保留当前焦点，阻止重复提交，回执不抢走用户移开的焦点', async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  const props = { value: { text: '合成笔记', items: [] }, onChange: vi.fn(), onCancel: vi.fn(), onSubmit }
  const view = (saving: boolean) => <>
    <CapturePreview {...props} disabled={saving} saving={saving} />
    <button type="button">其他操作</button>
  </>
  const { rerender } = render(view(false))
  const submit = screen.getByRole('button', { name: '确认录入清单' })
  await user.click(submit)
  rerender(view(true))
  expect(document.activeElement).toBe(submit)
  expect(submit.getAttribute('aria-disabled')).toBe('true')
  expect(submit.tabIndex).toBe(-1)
  await user.keyboard('{Enter} ')
  await user.click(submit)
  expect(onSubmit).toHaveBeenCalledTimes(1)
  await user.tab()
  const other = screen.getByRole('button', { name: '其他操作' })
  expect(document.activeElement).toBe(other)
  rerender(view(false))
  expect(document.activeElement).toBe(other)
  expect(submit.tabIndex).toBe(0)
  expect(submit.hasAttribute('aria-disabled')).toBe(false)
})

type HarnessOptions = {
  initialDraft?: CaptureDraftState
  limits?: CaptureLimits
  cameraPermission?: CameraPermissionState
  onRequestNativeCamera?: (request: NativeCameraRequest) => void
  onRequestNativeAlbum?: () => void
  onRequestNativeFiles?: () => void
  disabled?: boolean
}

function renderCapturePreview(options: HarnessOptions = {}) {
  const user = userEvent.setup()
  const onChange = vi.fn<(next: CaptureDraftState) => void>()
  const onSubmit = vi.fn<(payload: CaptureSubmissionPayload) => void>()
  const onCancel = vi.fn<(draft: CaptureDraftState) => void>()

  let latestDraft: CaptureDraftState = options.initialDraft ?? { text: '', items: [] }

  function Harness() {
    const [draft, setDraft] = useState<CaptureDraftState>(latestDraft)

    return (
      <CapturePreview
        value={draft}
        onChange={(next) => {
          latestDraft = next
          setDraft(next)
          onChange(next)
        }}
        onSubmit={onSubmit}
        onCancel={onCancel}
        limits={options.limits}
        cameraPermission={options.cameraPermission}
        onRequestNativeCamera={options.onRequestNativeCamera}
        onRequestNativeAlbum={options.onRequestNativeAlbum}
        onRequestNativeFiles={options.onRequestNativeFiles}
        disabled={options.disabled}
      />
    )
  }

  const utils = render(<Harness />)
  return {
    ...utils,
    user,
    onChange,
    onSubmit,
    onCancel,
    getDraft: () => latestDraft,
  }
}

describe('capture-state threshold boundaries and pure state helpers', () => {
  test('classifyFileSize and initialDecisionForStatus match exact 25 MiB / 100 MiB boundaries', () => {
    expect(DEFAULT_CAPTURE_LIMITS).toEqual({
      promptBytes: 26_214_400,
      maxFileBytes: 104_857_600,
    })

    expect(classifyFileSize(0, DEFAULT_CAPTURE_LIMITS)).toBe('within_limit')
    expect(classifyFileSize(26_214_400, DEFAULT_CAPTURE_LIMITS)).toBe('within_limit')
    expect(classifyFileSize(26_214_401, DEFAULT_CAPTURE_LIMITS)).toBe('over_prompt_threshold')
    expect(classifyFileSize(104_857_600, DEFAULT_CAPTURE_LIMITS)).toBe('over_prompt_threshold')
    expect(classifyFileSize(104_857_601, DEFAULT_CAPTURE_LIMITS)).toBe('over_hard_limit')

    expect(initialDecisionForStatus('within_limit')).toBe('managed')
    expect(initialDecisionForStatus('over_prompt_threshold')).toBe('awaiting_prompt_confirmation')
    expect(initialDecisionForStatus('over_hard_limit')).toBe('blocked_hard_limit')

    expect(formatBytes(-1)).toBe('0 B')
    expect(formatBytes(100)).toBe('100 B')
    expect(formatBytes(26_214_400)).toBe('25.00 MiB')
    expect(formatBytes(104_857_600)).toBe('100.00 MiB')
  })

  test('updateFileDecision refuses managed decision for over_hard_limit items and allows switch_to_external', () => {
    const customLimits: CaptureLimits = { promptBytes: 100, maxFileBytes: 200 }
    const overHardFile = makeSizedFile('huge.bin', 201, '')
    const item = createFileItem(overHardFile, 'file', customLimits, () => 'item-hard')

    expect(item.mediaType).toBe(FALLBACK_MEDIA_TYPE)
    expect(item.limitStatus).toBe('over_hard_limit')
    expect(item.uploadDecision).toBe('blocked_hard_limit')

    const attemptedManaged = updateFileDecision([item], 'item-hard', 'managed')
    const afterRefusal = attemptedManaged[0]
    expect(afterRefusal?.kind).toBe('file')
    if (afterRefusal?.kind === 'file') {
      expect(afterRefusal.uploadDecision).toBe('blocked_hard_limit')
    }

    const blockedPayload = buildSubmissionPayload({ text: '', items: attemptedManaged })
    expect(blockedPayload.managedFiles).toHaveLength(0)
    expect(blockedPayload.blockedHardLimitIds).toEqual(['item-hard'])

    const switched = updateFileDecision([item], 'item-hard', 'switch_to_external', 'NAS/huge.bin')
    const switchedPayload = buildSubmissionPayload({ text: '', items: switched })
    expect(switchedPayload.blockedHardLimitIds).toEqual([])
    expect(switchedPayload.managedFiles).toEqual([])
    expect(switchedPayload.externalRefs).toEqual([
      {
        id: 'item-hard',
        position: 0,
        locator: 'NAS/huge.bin',
        fromOversizedFile: true,
      },
    ])

    // Empty fallback locator still blocks submission
    const clearedLocator = updateFileDecision(switched, 'item-hard', 'switch_to_external', '   ')
    const clearedPayload = buildSubmissionPayload({ text: '', items: clearedLocator })
    expect(clearedPayload.externalRefs).toEqual([])
    expect(clearedPayload.blockedHardLimitIds).toEqual([])
    expect(clearedPayload.invalidExternalFallbackIds).toEqual(['item-hard'])
  })

  test('validateExternalInput enforces non-empty, 4096 char limit without truncation, and device max length', () => {
    expect(validateExternalInput({ locator: '' }).ok).toBe(false)
    expect(validateExternalInput({ locator: '   ' }).ok).toBe(false)

    const exact4096 = 'a'.repeat(MAX_EXTERNAL_LOCATOR_LENGTH)
    const ok4096 = validateExternalInput({ locator: exact4096, device: '  Bruker-400  ' })
    expect(ok4096).toEqual({ ok: true, locator: exact4096, device: '  Bruker-400  ' })

    const over4096 = 'a'.repeat(MAX_EXTERNAL_LOCATOR_LENGTH + 1)
    const rejected = validateExternalInput({ locator: over4096 })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.error).toContain('4096')
      expect(rejected.error).toContain('4097')
    }

    const tooLongDevice = validateExternalInput({ locator: 'NMR/1/fid', device: 'd'.repeat(256) })
    expect(tooLongDevice.ok).toBe(false)

    const appended = appendExternalItem([], { locator: 'NMR_L18/1/fid', device: 'Bruker-400' }, () => 'ext-1')
    expect(appended.ok).toBe(true)
    if (appended.ok) {
      expect(appended.added).toEqual({
        id: 'ext-1',
        kind: 'external',
        locator: 'NMR_L18/1/fid',
        device: 'Bruker-400',
      })
    }
  })

  test('reorderItems and replaceFileItem preserve immutability and handle no-op boundaries', () => {
    const fileA = makeSizedFile('a.jpg', 10, 'image/jpeg', 1)
    const fileB = makeSizedFile('b.jpg', 12, 'image/jpeg', 2)
    const itemA = createFileItem(fileA, 'album', DEFAULT_CAPTURE_LIMITS, () => 'a')
    const itemB = createFileItem(fileB, 'album', DEFAULT_CAPTURE_LIMITS, () => 'b')

    expect(reorderItems([itemA, itemB], -1, 0)).toEqual([itemA, itemB])
    expect(reorderItems([itemA, itemB], 0, 5)).toEqual([itemA, itemB])
    expect(reorderItems([itemA, itemB], 1, 1)).toEqual([itemA, itemB])
    expect(reorderItems([itemA, itemB], 0, 1)).toEqual([itemB, itemA])

    expect(replaceFileItem([itemA, itemB], 'a', null, 'camera', DEFAULT_CAPTURE_LIMITS)).toEqual([
      itemA,
      itemB,
    ])
  })
})

describe('CapturePreview — native callbacks, web fallbacks, and camera permissions', () => {
  test('invokes native camera, album, file, and retake callbacks when provided', async () => {
    const onRequestNativeCamera = vi.fn<(request: NativeCameraRequest) => void>()
    const onRequestNativeAlbum = vi.fn<() => void>()
    const onRequestNativeFiles = vi.fn<() => void>()

    const existingFile = makeSizedFile('shot.jpg', 16, 'image/jpeg', 5)
    const existingItem = createFileItem(existingFile, 'camera', DEFAULT_CAPTURE_LIMITS, () => 'slot-0')

    const { user } = renderCapturePreview({
      initialDraft: { text: '', items: [existingItem] },
      onRequestNativeCamera,
      onRequestNativeAlbum,
      onRequestNativeFiles,
    })

    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(onRequestNativeCamera).toHaveBeenNthCalledWith(1, { mode: 'append' })

    await user.click(screen.getByRole('button', { name: '相册多选' }))
    expect(onRequestNativeAlbum).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '选择文件' }))
    expect(onRequestNativeFiles).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：shot.jpg' }))
    expect(onRequestNativeCamera).toHaveBeenNthCalledWith(2, { mode: 'retake', targetId: 'slot-0' })
  })

  test('falls back to hidden browser file inputs when native callbacks are omitted', async () => {
    const { user } = renderCapturePreview()

    const cameraInput = screen.getByTestId('capture-camera-input') as HTMLInputElement
    const albumInput = screen.getByTestId('capture-album-input') as HTMLInputElement
    const filesInput = screen.getByTestId('capture-files-input') as HTMLInputElement

    const cameraClickSpy = vi.spyOn(cameraInput, 'click')
    const albumClickSpy = vi.spyOn(albumInput, 'click')
    const filesClickSpy = vi.spyOn(filesInput, 'click')

    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(cameraClickSpy).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '相册多选' }))
    expect(albumClickSpy).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '选择文件' }))
    expect(filesClickSpy).toHaveBeenCalledTimes(1)

    await user.upload(cameraInput, makeSizedFile('cam.jpg', 12, 'image/jpeg', 1))
    await user.upload(albumInput, makeSizedFile('alb.png', 14, 'image/png', 2))
    await user.upload(filesInput, makeSizedFile('spec.csv', 18, 'text/csv', 3))

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]!).getByText('相机拍摄')).toBeTruthy()
    expect(within(rows[1]!).getByText('相册选择')).toBeTruthy()
    expect(within(rows[2]!).getByText('文件导入')).toBeTruthy()
  })

  test('when cameraPermission="denied", shows alert banner, blocks native camera, and keeps all other inputs operable', async () => {
    const onRequestNativeCamera = vi.fn<(request: NativeCameraRequest) => void>()
    const onRequestNativeAlbum = vi.fn<() => void>()
    const onRequestNativeFiles = vi.fn<() => void>()

    const { user, getDraft } = renderCapturePreview({
      cameraPermission: 'denied',
      onRequestNativeCamera,
      onRequestNativeAlbum,
      onRequestNativeFiles,
    })

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('相机权限已被拒绝')

    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(onRequestNativeCamera).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toContain('相机不可用或权限被拒绝')

    await user.click(screen.getByRole('button', { name: '相册多选' }))
    expect(onRequestNativeAlbum).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '选择文件' }))
    expect(onRequestNativeFiles).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'LabPC/raw/run01')
    await user.click(screen.getByRole('button', { name: '添加位置引用' }))
    expect(screen.getByText('LabPC/raw/run01')).toBeTruthy()

    const textarea = screen.getByLabelText('文字说明或粘贴内容')
    await user.type(textarea, '相机拒权后仍可继续录入说明')
    expect((textarea as HTMLTextAreaElement).value).toBe('相机拒权后仍可继续录入说明')
    expect(getDraft().text).toBe('相机拒权后仍可继续录入说明')
    expect(getDraft().items).toHaveLength(1)
  })

  test('when cameraPermission="unavailable", shows alert banner, blocks camera, and keeps other flows working', async () => {
    const onRequestNativeCamera = vi.fn<(request: NativeCameraRequest) => void>()

    const { user } = renderCapturePreview({
      cameraPermission: 'unavailable',
      onRequestNativeCamera,
    })

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('当前设备未检测到可用相机')

    const cameraInput = screen.getByTestId('capture-camera-input') as HTMLInputElement
    const cameraClickSpy = vi.spyOn(cameraInput, 'click')

    await user.click(screen.getByRole('button', { name: '拍照' }))
    expect(onRequestNativeCamera).not.toHaveBeenCalled()
    expect(cameraClickSpy).not.toHaveBeenCalled()

    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '无相机台式机记录')
    expect((screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('CapturePreview — File immutability, multi-page ordering, duplicates, and retake/cancel', () => {
  test('keeps two duplicate-named page.jpg files separately with exact original File refs & bytes, and reorders strictly', async () => {
    const bytesA = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6])
    const bytesB = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 99, 98, 97, 96, 95, 94, 93, 92])
    const fileA = new File([bytesA], 'page.jpg', { type: 'image/jpeg' })
    const fileB = new File([bytesB], 'page.jpg', { type: 'image/jpeg' })

    const { user, onSubmit, getDraft } = renderCapturePreview()

    const albumInput = screen.getByTestId('capture-album-input') as HTMLInputElement
    await user.upload(albumInput, [fileA, fileB])

    const list = screen.getByRole('list')
    let items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(2)

    // Both keep separate IDs and display duplicate-name badge
    const id0 = items[0]!.getAttribute('data-capture-item-id')
    const id1 = items[1]!.getAttribute('data-capture-item-id')
    expect(id0).toBeTruthy()
    expect(id1).toBeTruthy()
    expect(id0).not.toBe(id1)
    expect(within(list).getAllByText('同名文件（独立保留）')).toHaveLength(2)

    expect(within(items[0]!).getByText('第 1 项')).toBeTruthy()
    expect(within(items[0]!).getByText(/10 B/)).toBeTruthy()
    expect(within(items[1]!).getByText('第 2 项')).toBeTruthy()
    expect(within(items[1]!).getByText(/12 B/)).toBeTruthy()

    // Verify original File object references and exact byte content
    const draftAfterUpload = getDraft()
    expect(draftAfterUpload.items).toHaveLength(2)
    const firstItem = draftAfterUpload.items[0]
    const secondItem = draftAfterUpload.items[1]
    expect(firstItem?.kind === 'file' && firstItem.file).toBe(fileA)
    expect(secondItem?.kind === 'file' && secondItem.file).toBe(fileB)
    expect(Array.from(await readFileBytes(fileA))).toEqual(Array.from(bytesA))
    expect(Array.from(await readFileBytes(fileB))).toEqual(Array.from(bytesB))

    // Boundary disabled states before reorder
    expect((within(items[0]!).getByRole('button', { name: /上移/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(items[1]!).getByRole('button', { name: /下移/ }) as HTMLButtonElement).disabled).toBe(true)

    // Reorder: move second item up to index 0
    await user.click(within(items[1]!).getByRole('button', { name: /上移/ }))
    expect(screen.getByRole('status').textContent).toContain('移动至第 1 项，共 2 项')

    items = within(list).getAllByRole('listitem')
    expect(items[0]!.getAttribute('data-capture-item-id')).toBe(id1)
    expect(items[1]!.getAttribute('data-capture-item-id')).toBe(id0)
    expect(within(items[0]!).getByText(/12 B/)).toBeTruthy()
    expect(within(items[1]!).getByText(/10 B/)).toBeTruthy()

    // Submit after moving up -> positions strictly 0 (fileB), 1 (fileA)
    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const payloadAfterUp = onSubmit.mock.calls[0]![0]
    expect(payloadAfterUp.managedFiles).toHaveLength(2)
    expect(payloadAfterUp.managedFiles[0]!.position).toBe(0)
    expect(payloadAfterUp.managedFiles[0]!.file).toBe(fileB)
    expect(payloadAfterUp.managedFiles[1]!.position).toBe(1)
    expect(payloadAfterUp.managedFiles[1]!.file).toBe(fileA)
    expect(Array.from(await readFileBytes(payloadAfterUp.managedFiles[0]!.file))).toEqual(
      Array.from(bytesB),
    )
    expect(Array.from(await readFileBytes(payloadAfterUp.managedFiles[1]!.file))).toEqual(
      Array.from(bytesA),
    )

    // Reorder back with 下移 on first item -> returns to [fileA, fileB]
    await user.click(within(items[0]!).getByRole('button', { name: /下移/ }))
    expect(screen.getByRole('status').textContent).toContain('移动至第 2 项，共 2 项')

    items = within(list).getAllByRole('listitem')
    expect(items[0]!.getAttribute('data-capture-item-id')).toBe(id0)
    expect(items[1]!.getAttribute('data-capture-item-id')).toBe(id1)

    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    const payloadAfterDown = onSubmit.mock.calls[1]![0]
    expect(payloadAfterDown.managedFiles[0]!.position).toBe(0)
    expect(payloadAfterDown.managedFiles[0]!.file).toBe(fileA)
    expect(payloadAfterDown.managedFiles[1]!.position).toBe(1)
    expect(payloadAfterDown.managedFiles[1]!.file).toBe(fileB)
  })

  test('retake replaces ONLY target slot, empty retake selection is a no-op, and cancel preserves entire draft', async () => {
    const slot0Bytes = new Uint8Array([1, 2, 3, 4])
    const slot1Bytes = new Uint8Array([50, 51, 52, 53, 54])
    const replacementBytes = new Uint8Array([200, 201, 202, 203, 204, 205])
    const file0 = new File([slot0Bytes], 'plate-1.jpg', { type: 'image/jpeg' })
    const file1 = new File([slot1Bytes], 'plate-2.jpg', { type: 'image/jpeg' })
    const replacement = new File([replacementBytes], 'plate-1-retake.jpg', { type: 'image/jpeg' })

    const { user, onChange, onCancel, getDraft } = renderCapturePreview({
      initialDraft: { text: '初始实验备注', items: [] },
    })

    await user.upload(screen.getByTestId('capture-album-input'), [file0, file1])
    const initialItems = getDraft().items
    const slot0Id = initialItems[0]!.id
    const slot1Id = initialItems[1]!.id

    // Cancel retake via empty selection: must NOT call onChange or lose text/items
    const callsBeforeEmptyRetake = onChange.mock.calls.length
    await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：plate-1.jpg' }))
    const retakeInput = screen.getByTestId('capture-retake-input') as HTMLInputElement
    fireEvent.change(retakeInput, { target: { files: [] } })

    expect(onChange.mock.calls.length).toBe(callsBeforeEmptyRetake)
    const draftAfterEmptyRetake = getDraft()
    expect(draftAfterEmptyRetake.text).toBe('初始实验备注')
    expect(draftAfterEmptyRetake.items).toHaveLength(2)
    const kept0 = draftAfterEmptyRetake.items[0]
    const kept1 = draftAfterEmptyRetake.items[1]
    expect(kept0?.kind === 'file' && kept0.file).toBe(file0)
    expect(kept1?.kind === 'file' && kept1.file).toBe(file1)

    // Perform actual retake on slot 0
    await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：plate-1.jpg' }))
    await user.upload(retakeInput, replacement)

    expect(screen.getByRole('status').textContent).toContain('已替换原件为 plate-1-retake.jpg')
    const draftAfterRetake = getDraft()
    expect(draftAfterRetake.text).toBe('初始实验备注')
    expect(draftAfterRetake.items).toHaveLength(2)

    const updated0 = draftAfterRetake.items[0]!
    const preserved1 = draftAfterRetake.items[1]!
    expect(updated0.id).toBe(slot0Id)
    expect(updated0.kind).toBe('file')
    if (updated0.kind === 'file') {
      expect(updated0.file).toBe(replacement)
      expect(updated0.name).toBe('plate-1-retake.jpg')
      expect(updated0.origin).toBe('file')
      expect(Array.from(await readFileBytes(updated0.file))).toEqual(Array.from(replacementBytes))
    }

    expect(preserved1.id).toBe(slot1Id)
    expect(preserved1.kind).toBe('file')
    if (preserved1.kind === 'file') {
      expect(preserved1.file).toBe(file1)
      expect(preserved1.name).toBe('plate-2.jpg')
      expect(Array.from(await readFileBytes(preserved1.file))).toEqual(Array.from(slot1Bytes))
    }

    // Clicking 取消 passes full current draft to onCancel without losing text or items
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    const cancelledDraft = onCancel.mock.calls[0]![0]
    expect(cancelledDraft.text).toBe('初始实验备注')
    expect(cancelledDraft.items).toHaveLength(2)
    expect(cancelledDraft.items[0]!.kind === 'file' && cancelledDraft.items[0]!.file).toBe(replacement)
    expect(cancelledDraft.items[1]!.kind === 'file' && cancelledDraft.items[1]!.file).toBe(file1)
  })

  test('creates preview object URLs for images and revokes them on removal and unmount', async () => {
    let urlCounter = 0
    const createdUrls: string[] = []
    const revokedUrls: string[] = []

    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlCounter += 1
      const url = `blob:mock-preview-${urlCounter}`
      createdUrls.push(url)
      return url
    })
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url)
    })

    const img1 = makeSizedFile('a.png', 16, 'image/png', 1)
    const img2 = makeSizedFile('b.png', 16, 'image/png', 2)
    const { user, unmount } = renderCapturePreview()

    await user.upload(screen.getByTestId('capture-album-input'), [img1, img2])
    expect(createSpy).toHaveBeenCalledTimes(2)
    expect(screen.getByAltText('第 1 项原件预览：a.png').getAttribute('src')).toBe(createdUrls[0])

    await user.click(screen.getByRole('button', { name: '移除第 1 项：a.png' }))
    expect(revokedUrls).toContain(createdUrls[0])

    unmount()
    expect(revokeSpy).toHaveBeenCalledWith(createdUrls[1])
  })
})

describe('CapturePreview — Windows clipboard paste and drag-and-drop', () => {
  test('pastes image File from clipboardData.files with 剪贴板粘贴 origin while keeping existing text', async () => {
    const pastedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 42, 43])
    const pastedImage = new File([pastedBytes], 'clipboard-shot.png', { type: 'image/png' })

    const { getDraft } = renderCapturePreview({
      initialDraft: { text: '已有滴定曲线记录', items: [] },
    })

    const dropzone = screen.getByTestId('capture-dropzone')
    fireEvent.paste(dropzone, {
      clipboardData: {
        files: [pastedImage],
        items: [],
        getData: () => '',
      },
    })

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByText('clipboard-shot.png')).toBeTruthy()
    expect(within(rows[0]!).getByText('剪贴板粘贴')).toBeTruthy()

    const draft = getDraft()
    expect(draft.text).toBe('已有滴定曲线记录')
    expect(draft.items).toHaveLength(1)
    expect(draft.items[0]!.kind === 'file' && draft.items[0]!.file).toBe(pastedImage)
    expect(Array.from(await readFileBytes(pastedImage))).toEqual(Array.from(pastedBytes))

    // Also supports clipboardData.items fallback and plain-text paste outside textarea
    const fallbackFile = makeSizedFile('snip-2.png', 14, 'image/png', 8)
    fireEvent.paste(dropzone, {
      clipboardData: {
        files: [],
        items: [{ kind: 'file', getAsFile: () => fallbackFile }],
        getData: () => '',
      },
    })
    expect(screen.getAllByRole('listitem')).toHaveLength(2)

    fireEvent.paste(dropzone, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? '追加的剪贴板参数：pH=6.8' : ''),
      },
    })
    expect(getDraft().text).toBe('已有滴定曲线记录\n追加的剪贴板参数：pH=6.8')
  })

  test('drops multiple Files onto capture-dropzone in exact order with 拖放导入 origin', async () => {
    const f1 = makeSizedFile('01-spectrum.csv', 24, 'text/csv', 1)
    const f2 = makeSizedFile('02-gel.png', 32, 'image/png', 2)
    const f3 = makeSizedFile('03-raw.fid', 40, '', 3)

    const { user, onSubmit } = renderCapturePreview()
    const dropzone = screen.getByTestId('capture-dropzone')

    fireEvent.dragEnter(dropzone)
    fireEvent.dragOver(dropzone)
    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [f1, f2, f3],
      },
    })

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]!).getByText('01-spectrum.csv')).toBeTruthy()
    expect(within(rows[0]!).getByText('拖放导入')).toBeTruthy()
    expect(within(rows[1]!).getByText('02-gel.png')).toBeTruthy()
    expect(within(rows[1]!).getByText('拖放导入')).toBeTruthy()
    expect(within(rows[2]!).getByText('03-raw.fid')).toBeTruthy()
    expect(within(rows[2]!).getByText('拖放导入')).toBeTruthy()
    expect(within(rows[2]!).getByText(/application\/octet-stream/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const payload = onSubmit.mock.calls[0]![0]
    expect(payload.managedFiles.map((entry) => [entry.position, entry.name, entry.origin])).toEqual([
      [0, '01-spectrum.csv', 'drop'],
      [1, '02-gel.png', 'drop'],
      [2, '03-raw.fid', 'drop'],
    ])
    expect(payload.managedFiles[0]!.file).toBe(f1)
    expect(payload.managedFiles[1]!.file).toBe(f2)
    expect(payload.managedFiles[2]!.file).toBe(f3)
  })
})

describe('CapturePreview — 25 MiB prompt threshold & 100 MiB hard limit UI enforcement', () => {
  test('renders default 25.00 MiB / 100.00 MiB threshold tags and blocks submit for boundary items under DEFAULT_CAPTURE_LIMITS', async () => {
    const dummyWithin = makeSizedFile('within-25m.bin', 8)
    const dummyPrompt = makeSizedFile('over-25m.bin', 8)
    const dummyEdge = makeSizedFile('exact-100m.bin', 8)
    const dummyHard = makeSizedFile('over-100m.bin', 8)

    const items = [
      {
        id: 'b-within',
        kind: 'file' as const,
        file: dummyWithin,
        name: 'within-25m.bin',
        bytes: 26_214_400,
        mediaType: FALLBACK_MEDIA_TYPE,
        origin: 'file' as const,
        limitStatus: classifyFileSize(26_214_400, DEFAULT_CAPTURE_LIMITS),
        uploadDecision: initialDecisionForStatus(classifyFileSize(26_214_400, DEFAULT_CAPTURE_LIMITS)),
      },
      {
        id: 'b-prompt',
        kind: 'file' as const,
        file: dummyPrompt,
        name: 'over-25m.bin',
        bytes: 26_214_401,
        mediaType: FALLBACK_MEDIA_TYPE,
        origin: 'file' as const,
        limitStatus: classifyFileSize(26_214_401, DEFAULT_CAPTURE_LIMITS),
        uploadDecision: initialDecisionForStatus(classifyFileSize(26_214_401, DEFAULT_CAPTURE_LIMITS)),
        externalFallbackLocator: 'over-25m.bin',
      },
      {
        id: 'b-edge',
        kind: 'file' as const,
        file: dummyEdge,
        name: 'exact-100m.bin',
        bytes: 104_857_600,
        mediaType: FALLBACK_MEDIA_TYPE,
        origin: 'file' as const,
        limitStatus: classifyFileSize(104_857_600, DEFAULT_CAPTURE_LIMITS),
        uploadDecision: initialDecisionForStatus(classifyFileSize(104_857_600, DEFAULT_CAPTURE_LIMITS)),
        externalFallbackLocator: 'exact-100m.bin',
      },
      {
        id: 'b-hard',
        kind: 'file' as const,
        file: dummyHard,
        name: 'over-100m.bin',
        bytes: 104_857_601,
        mediaType: FALLBACK_MEDIA_TYPE,
        origin: 'file' as const,
        limitStatus: classifyFileSize(104_857_601, DEFAULT_CAPTURE_LIMITS),
        uploadDecision: initialDecisionForStatus(classifyFileSize(104_857_601, DEFAULT_CAPTURE_LIMITS)),
        externalFallbackLocator: 'over-100m.bin',
      },
    ]

    const { user, onSubmit } = renderCapturePreview({
      initialDraft: { text: '', items },
    })

    expect(screen.getByText(/托管提示阈值 25\.00 MiB · 单文件上限 100\.00 MiB/)).toBeTruthy()
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(4)
    expect(rows[0]!.getAttribute('data-limit-status')).toBe('within_limit')
    expect(rows[1]!.getAttribute('data-limit-status')).toBe('over_prompt_threshold')
    expect(rows[2]!.getAttribute('data-limit-status')).toBe('over_prompt_threshold')
    expect(rows[3]!.getAttribute('data-limit-status')).toBe('over_hard_limit')

    expect(within(rows[1]!).getByText('超过 25.00 MiB 提示阈值')).toBeTruthy()
    expect(within(rows[2]!).getByText('超过 25.00 MiB 提示阈值')).toBeTruthy()
    expect(within(rows[3]!).getByText('超过 100.00 MiB 硬上限')).toBeTruthy()

    const submitBtn = screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    await user.click(within(rows[1]!).getByRole('button', { name: '仍托管上传' }))
    await user.click(within(rows[2]!).getByRole('button', { name: '仍托管上传' }))
    expect(submitBtn.disabled).toBe(true)

    await user.click(within(rows[3]!).getByRole('button', { name: '改为仅登记位置' }))
    expect(submitBtn.disabled).toBe(false)

    await user.click(submitBtn)
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const payload = onSubmit.mock.calls[0]![0]
    expect(payload.managedFiles.map((entry) => entry.name)).toEqual([
      'within-25m.bin',
      'over-25m.bin',
      'exact-100m.bin',
    ])
    expect(payload.externalRefs).toEqual([
      {
        id: 'b-hard',
        position: 3,
        locator: 'over-100m.bin',
        fromOversizedFile: true,
      },
    ])
  })

  test('enforces promptBytes=100 and maxFileBytes=200 across 100, 101, 200, 201-byte real Files', async () => {
    const customLimits: CaptureLimits = { promptBytes: 100, maxFileBytes: 200 }

    // 1. 100-byte file: within_limit, submit immediately enabled
    {
      const file100 = makeSizedFile('exact-100.bin', 100, 'application/octet-stream', 1)
      const { user, onSubmit, unmount } = renderCapturePreview({ limits: customLimits })
      await user.upload(screen.getByTestId('capture-files-input'), file100)

      const submitBtn = screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement
      expect(submitBtn.disabled).toBe(false)
      await user.click(submitBtn)
      expect(onSubmit).toHaveBeenCalledTimes(1)
      expect(onSubmit.mock.calls[0]![0].managedFiles[0]!.file).toBe(file100)
      unmount()
    }

    // 2. 101-byte file: blocks submit until user chooses 仍托管上传 OR 改为仅登记位置
    {
      const file101 = makeSizedFile('prompt-101.bin', 101, 'application/octet-stream', 2)
      const { user, onSubmit, unmount } = renderCapturePreview({ limits: customLimits })
      await user.upload(screen.getByTestId('capture-files-input'), file101)

      const submitBtn = screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement
      expect(submitBtn.disabled).toBe(true)
      expect(screen.getByText(/超过 100 B 提示阈值/)).toBeTruthy()

      // Choose 仍托管上传 -> enables submit into managedFiles
      await user.click(screen.getByRole('button', { name: '仍托管上传' }))
      expect(submitBtn.disabled).toBe(false)
      await user.click(submitBtn)
      expect(onSubmit).toHaveBeenCalledTimes(1)
      expect(onSubmit.mock.calls[0]![0].managedFiles).toHaveLength(1)
      expect(onSubmit.mock.calls[0]![0].managedFiles[0]!.file).toBe(file101)
      expect(onSubmit.mock.calls[0]![0].externalRefs).toHaveLength(0)

      // Switch same 101-byte item to 改为仅登记位置 -> submits in externalRefs
      await user.click(screen.getByRole('button', { name: '改为仅登记位置' }))
      expect(submitBtn.disabled).toBe(false)
      await user.click(submitBtn)
      expect(onSubmit).toHaveBeenCalledTimes(2)
      expect(onSubmit.mock.calls[1]![0].managedFiles).toHaveLength(0)
      expect(onSubmit.mock.calls[1]![0].externalRefs).toEqual([
        expect.objectContaining({
          position: 0,
          locator: 'prompt-101.bin',
          fromOversizedFile: true,
        }),
      ])
      unmount()
    }

    // 3. 200-byte file: exact hard-limit boundary is still over_prompt_threshold (can be confirmed managed)
    {
      const file200 = makeSizedFile('edge-200.bin', 200, 'application/octet-stream', 3)
      const { user, onSubmit, unmount } = renderCapturePreview({ limits: customLimits })
      await user.upload(screen.getByTestId('capture-files-input'), file200)

      const submitBtn = screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement
      expect(submitBtn.disabled).toBe(true)
      const itemEl = screen.getByRole('listitem')
      expect(itemEl.getAttribute('data-limit-status')).toBe('over_prompt_threshold')

      await user.click(screen.getByRole('button', { name: '仍托管上传' }))
      expect(submitBtn.disabled).toBe(false)
      await user.click(submitBtn)
      expect(onSubmit.mock.calls[0]![0].managedFiles[0]!.file).toBe(file200)
      unmount()
    }

    // 4. 201-byte file: over_hard_limit, cannot be marked managed, switches to external without reading bytes
    {
      const file201 = makeSizedFile('hard-201.bin', 201, 'application/octet-stream', 4)
      const watchMethod = (method: 'arrayBuffer' | 'text' | 'stream' | 'slice') => {
        const candidate = file201[method]
        if (typeof candidate === 'function') {
          return vi.spyOn(file201, method)
        }
        const spy = vi.fn(() => {
          throw new Error(`Oversized file method ${method} must not be called`)
        })
        Object.defineProperty(file201, method, { value: spy, configurable: true })
        return spy
      }
      const arrayBufferSpy = watchMethod('arrayBuffer')
      const textSpy = watchMethod('text')
      const streamSpy = watchMethod('stream')
      const sliceSpy = watchMethod('slice')
      const readerArrayBufferSpy = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer')
      const readerTextSpy = vi.spyOn(FileReader.prototype, 'readAsText')
      const readerDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL')
      const readerBinarySpy = vi.spyOn(FileReader.prototype, 'readAsBinaryString')
      const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL')

      const { user, onSubmit, getDraft, unmount } = renderCapturePreview({ limits: customLimits })
      await user.upload(screen.getByTestId('capture-files-input'), file201)

      const submitBtn = screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement
      expect(submitBtn.disabled).toBe(true)
      expect(screen.getByRole('listitem').getAttribute('data-limit-status')).toBe('over_hard_limit')
      expect(screen.queryByRole('button', { name: '仍托管上传' })).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain('禁止托管上传')

      // Direct state helper also refuses marking over_hard_limit item as managed
      const draftItems = getDraft().items
      const refused = updateFileDecision(draftItems, draftItems[0]!.id, 'managed')
      expect(refused[0]!.kind === 'file' && refused[0]!.uploadDecision).toBe('blocked_hard_limit')

      // Switch to external reference and submit
      await user.click(screen.getByRole('button', { name: '改为仅登记位置' }))
      expect(submitBtn.disabled).toBe(false)
      expect(screen.getByText('已改仅登记位置')).toBeTruthy()

      const locatorInput = screen.getByLabelText('仅登记位置标识（不读取文件字节）') as HTMLInputElement
      expect(locatorInput.value).toBe('hard-201.bin')

      await user.click(submitBtn)
      expect(onSubmit).toHaveBeenCalledTimes(1)
      const payload = onSubmit.mock.calls[0]![0]
      expect(payload.managedFiles).toEqual([])
      expect(payload.blockedHardLimitIds).toEqual([])
      expect(payload.externalRefs).toEqual([
        {
          id: draftItems[0]!.id,
          position: 0,
          locator: 'hard-201.bin',
          fromOversizedFile: true,
        },
      ])

      // Zero byte reads happened anywhere
      expect(arrayBufferSpy).not.toHaveBeenCalled()
      expect(textSpy).not.toHaveBeenCalled()
      expect(streamSpy).not.toHaveBeenCalled()
      expect(sliceSpy).not.toHaveBeenCalled()
      expect(readerArrayBufferSpy).not.toHaveBeenCalled()
      expect(readerTextSpy).not.toHaveBeenCalled()
      expect(readerDataUrlSpy).not.toHaveBeenCalled()
      expect(readerBinarySpy).not.toHaveBeenCalled()
      expect(createObjectUrlSpy).not.toHaveBeenCalled()
      unmount()
    }
  })
})

describe('CapturePreview — external location registration (zero-byte-read & >4096 rejection)', () => {
  test('rejects empty and >4096 locators without truncation, and registers NMR_L18/1/fid with Bruker-400', async () => {
    const readerArrayBufferSpy = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer')
    const readerTextSpy = vi.spyOn(FileReader.prototype, 'readAsText')

    const { user, onSubmit } = renderCapturePreview()

    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    const locatorInput = screen.getByLabelText('文件或目录位置（必填）') as HTMLInputElement
    const deviceInput = screen.getByLabelText('所在设备或存储名（可选）') as HTMLInputElement
    const addBtn = screen.getByRole('button', { name: '添加位置引用' })

    // 1. Empty submission shows error
    await user.click(addBtn)
    expect(screen.getByRole('alert').textContent).toContain('不能留空')

    // 2. 4097 characters shows error mentioning 4096 and does NOT truncate input
    const overLimit = 'a'.repeat(4097)
    fireEvent.change(locatorInput, { target: { value: overLimit } })
    expect(locatorInput.value).toBe(overLimit)
    expect(locatorInput.value.length).toBe(4097)

    await user.click(addBtn)
    const lengthAlert = screen.getByRole('alert')
    expect(lengthAlert.textContent).toContain('4096')
    expect(locatorInput.value).toBe(overLimit)
    expect(locatorInput.value.length).toBe(4097)

    // 3. Valid external location NMR_L18/1/fid + device Bruker-400
    fireEvent.change(locatorInput, { target: { value: 'NMR_L18/1/fid' } })
    await user.type(deviceInput, 'Bruker-400')
    await user.click(addBtn)

    expect(screen.getByRole('status').textContent).toContain('未读取任何文件内容')
    const item = screen.getByRole('listitem')
    expect(within(item).getByText('NMR_L18/1/fid')).toBeTruthy()
    expect(within(item).getByText('仅登记位置 · 零读取')).toBeTruthy()
    expect(within(item).getByText('设备：Bruker-400')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const payload = onSubmit.mock.calls[0]![0]
    expect(payload.managedFiles).toEqual([])
    expect(payload.externalRefs).toEqual([
      expect.objectContaining({
        position: 0,
        locator: 'NMR_L18/1/fid',
        device: 'Bruker-400',
        fromOversizedFile: false,
      }),
    ])
    expect(readerArrayBufferSpy).not.toHaveBeenCalled()
    expect(readerTextSpy).not.toHaveBeenCalled()
  })
})

describe('CapturePreview — zero upload/fetch side effects', () => {
  test('never invokes globalThis.fetch across adding, pasting, dropping, reordering, switching external, submitting, and cancelling', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('CapturePreview must not perform network requests'))

    const { user, onSubmit, onCancel } = renderCapturePreview({
      limits: { promptBytes: 100, maxFileBytes: 200 },
    })

    // Add via album input
    await user.upload(
      screen.getByTestId('capture-album-input'),
      makeSizedFile('photo.jpg', 50, 'image/jpeg', 1),
    )

    // Paste image
    const dropzone = screen.getByTestId('capture-dropzone')
    fireEvent.paste(dropzone, {
      clipboardData: {
        files: [makeSizedFile('pasted.png', 60, 'image/png', 2)],
        items: [],
        getData: () => '',
      },
    })

    // Drop oversized file (> 200 B)
    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [makeSizedFile('oversized.bin', 201, 'application/octet-stream', 3)],
      },
    })

    // Reorder items
    const rows = screen.getAllByRole('listitem')
    await user.click(within(rows[1]!).getByRole('button', { name: /上移/ }))

    // Switch oversized file to external reference
    await user.click(screen.getByRole('button', { name: '改为仅登记位置' }))

    // Register pure external reference
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'Storage/exp-01.raw')
    await user.click(screen.getByRole('button', { name: '添加位置引用' }))

    // Add text, submit, and cancel
    await user.type(screen.getByLabelText('文字说明或粘贴内容'), '零网络请求验证')
    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('counts Unicode code points, preserves intentional locator whitespace, rejects NUL/lone surrogates, and shows inline fallback error', async () => {
    const user = userEvent.setup()

    // 4096 astral emoji code points (8192 UTF-16 units) must pass; 4097 must fail
    const maxEmoji = '🧪'.repeat(4096)
    expect(validateExternalInput({ locator: maxEmoji })).toEqual({ ok: true, locator: maxEmoji })
    expect(validateExternalInput({ locator: `${maxEmoji}🧪` }).ok).toBe(false)

    // Leading/trailing intentional whitespace in locator must be preserved verbatim
    expect(validateExternalInput({ locator: '  NMR_L18/run 1  ' })).toEqual({
      ok: true,
      locator: '  NMR_L18/run 1  ',
    })

    // NUL (U+0000) and unpaired UTF-16 surrogates must be rejected
    expect(validateExternalInput({ locator: 'NMR\u0000fid' }).ok).toBe(false)
    expect(validateExternalInput({ locator: 'NMR\ud800fid' }).ok).toBe(false)
    expect(validateExternalInput({ locator: 'NMR\udc00fid' }).ok).toBe(false)

    // UI shows inline error when fallback locator is cleared on an over-hard-limit item
    const hardFile = makeSizedFile('huge.raw', 201, 'application/octet-stream', 9)
    renderCapturePreview({
      limits: { promptBytes: 100, maxFileBytes: 200 },
      initialDraft: {
        text: '',
        items: [createFileItem(hardFile, 'file', { promptBytes: 100, maxFileBytes: 200 }, () => 'hard-1')],
      },
    })
    await user.click(screen.getByRole('button', { name: '改为仅登记位置' }))
    const fallbackInput = screen.getByLabelText('仅登记位置标识（不读取文件字节）')
    await user.clear(fallbackInput)
    expect(fallbackInput.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(/请填写外部文件位置/)).toBeTruthy()
    expect((screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement).disabled).toBe(true)
  })

  test('REQ-G03-01: enforces zero ObjectURL decoding for non-managed images, blocks late disabled/cancelled/draft-swapped inputs, guards unsubmitted external draft, validates 4096 note + text NUL, and re-evaluates tightened limits', async () => {
    const user = userEvent.setup()

    // 1. Zero URL.createObjectURL & zero <img> for over-hard-limit, awaiting-prompt, and switched-external PNG
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-preview')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const png201 = makeSizedFile('oversized.png', 201, 'image/png', 7)
    const png150 = makeSizedFile('prompted.png', 150, 'image/png', 8)
    const switchedItem = updateFileDecision(
      [createFileItem(png201, 'file', { promptBytes: 100, maxFileBytes: 200 }, () => 'png-201')],
      'png-201',
      'switch_to_external',
      'probe-path',
    )
    const promptedItem = createFileItem(png150, 'file', { promptBytes: 100, maxFileBytes: 200 }, () => 'png-150')

    const { unmount } = render(
      <CapturePreview
        value={{ text: '', items: [...switchedItem, promptedItem] }}
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        limits={{ promptBytes: 100, maxFileBytes: 200 }}
      />,
    )
    expect(createSpy).not.toHaveBeenCalled()
    expect(document.querySelectorAll('img')).toHaveLength(0)
    unmount()
    createSpy.mockRestore()
    revokeSpy.mockRestore()

    // 2. Late file-input change after disabled=true, cancel, or draftKey switch must NOT call onChange;
    //    replacing an ordinary file with an image must NOT mislabel it as 相机拍摄
    const lateOnChange = vi.fn()
    const baseFile = makeSizedFile('data.csv', 10, 'text/csv', 1)
    const baseItem = createFileItem(baseFile, 'file', { promptBytes: 100, maxFileBytes: 200 }, () => 'csv-1')
    const { rerender, unmount: unmount2 } = render(
      <CapturePreview
        value={{ text: 'draft-A', items: [baseItem] }}
        onChange={lateOnChange}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        cameraPermission="available"
        disabled={false}
        draftKey="draft-A"
      />,
    )
    const filesInput = screen.getByTestId('capture-files-input') as HTMLInputElement
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    rerender(
      <CapturePreview
        value={{ text: 'draft-A', items: [baseItem] }}
        onChange={lateOnChange}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        cameraPermission="available"
        disabled={true}
        draftKey="draft-A"
      />,
    )
    fireEvent.change(filesInput, { target: { files: [makeSizedFile('late.txt', 5, 'text/plain', 2)] } })
    expect(lateOnChange).not.toHaveBeenCalled()

    // Re-enable under a different draftKey -> stale armed file dialog still discarded
    rerender(
      <CapturePreview
        value={{ text: 'draft-B', items: [baseItem] }}
        onChange={lateOnChange}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        cameraPermission="available"
        disabled={false}
        draftKey="draft-B"
      />,
    )
    fireEvent.change(filesInput, { target: { files: [makeSizedFile('cross-draft.txt', 5, 'text/plain', 3)] } })
    expect(lateOnChange).not.toHaveBeenCalled()

    // Replacing ordinary file item (origin 'file') with PNG must label origin as 'file', NOT 'camera'
    await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：data.csv' }))
    const retakeInput = screen.getByTestId('capture-retake-input') as HTMLInputElement
    fireEvent.change(retakeInput, {
      target: { files: [makeSizedFile('replaced.png', 20, 'image/png', 4)] },
    })
    expect(lateOnChange).toHaveBeenCalledTimes(1)
    const replacedItem = lateOnChange.mock.calls[0]?.[0]?.items?.[0]
    expect(replacedItem?.kind === 'file' && replacedItem.origin).toBe('file')
    unmount2()

    // 3. Unsubmitted external form draft blocks silent submit with externalRefs=[] until added or discarded;
    //    cancel preserves typed external draft without silently clearing it
    const onSubmit3 = vi.fn()
    const onCancel3 = vi.fn()
    const { unmount: unmount3 } = render(
      <CapturePreview
        value={{ text: '已有正文', items: [] }}
        onChange={vi.fn()}
        onSubmit={onSubmit3}
        onCancel={onCancel3}
      />,
    )
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    const locInput = screen.getByLabelText('文件或目录位置（必填）') as HTMLInputElement
    await user.type(locInput, 'example.txt')
    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    expect(onSubmit3).not.toHaveBeenCalled()
    expect(locInput.value).toBe('example.txt')
    expect(screen.getByText(/尚未点击「添加位置引用」/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel3).not.toHaveBeenCalled()
    expect(locInput.value).toBe('example.txt')
    expect(screen.getByRole('alert').textContent).toContain('尚未点击「添加位置引用」')

    await user.click(screen.getByRole('button', { name: '放弃未添加的位置草稿' }))
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel3).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: '确认录入清单' }))
    expect(onSubmit3).toHaveBeenCalledTimes(1)
    unmount3()

    // 4. External note 4096/4097 Unicode code points & text NUL/lone surrogate blocked while preserving input
    const note4096 = '🧪'.repeat(4096)
    expect(validateExternalInput({ locator: 'a', note: note4096 })).toEqual({
      ok: true,
      locator: 'a',
      note: note4096,
    })
    expect(validateExternalInput({ locator: 'a', note: `${note4096}🧪` }).ok).toBe(false)

    const { unmount: unmount4 } = render(
      <CapturePreview
        value={{ text: '含空字符\u0000正文', items: [] }}
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    expect((screen.getByLabelText('文字说明或粘贴内容') as HTMLTextAreaElement).value).toBe('含空字符\u0000正文')
    expect(screen.getByRole('alert').textContent).toContain('正文不能包含空字符')
    expect((screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement).disabled).toBe(true)
    unmount4()

    // 5. Dynamic limits tightening re-evaluates existing managed items (201 B created under 300/400 -> blocked under 100/200)
    const file201 = makeSizedFile('shrunk-limit.bin', 201, 'application/octet-stream', 5)
    const createdUnderLoose = createFileItem(
      file201,
      'file',
      { promptBytes: 300, maxFileBytes: 400 },
      () => 'loose-1',
    )
    expect(createdUnderLoose.limitStatus).toBe('within_limit')
    expect(createdUnderLoose.uploadDecision).toBe('managed')

    const onSubmit5 = vi.fn()
    const { rerender: rerender5 } = render(
      <CapturePreview
        value={{ text: '保留文字', items: [createdUnderLoose] }}
        onChange={vi.fn()}
        onSubmit={onSubmit5}
        onCancel={vi.fn()}
        limits={{ promptBytes: 300, maxFileBytes: 400 }}
      />,
    )
    expect((screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement).disabled).toBe(false)

    rerender5(
      <CapturePreview
        value={{ text: '保留文字', items: [createdUnderLoose] }}
        onChange={vi.fn()}
        onSubmit={onSubmit5}
        onCancel={vi.fn()}
        limits={{ promptBytes: 100, maxFileBytes: 200 }}
      />,
    )
    expect((screen.getByRole('button', { name: '确认录入清单' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/超过托管硬上限/)).toBeTruthy()
    const strictPayload = buildSubmissionPayload(
      { text: '保留文字', items: [createdUnderLoose] },
      { promptBytes: 100, maxFileBytes: 200 },
    )
    expect(strictPayload.managedFiles).toEqual([])
    expect(strictPayload.blockedHardLimitIds).toEqual(['loose-1'])
  })

  test('REQ-G03-02: switching draftKey A -> B on the same mount point immediately isolates all local per-draft state and never leaks A inputs to B', async () => {
    const user = userEvent.setup()
    const onChangeA = vi.fn<(next: CaptureDraftState) => void>()
    const onChangeB = vi.fn<(next: CaptureDraftState) => void>()
    const onSubmitA = vi.fn<(payload: CaptureSubmissionPayload) => void>()
    const onSubmitB = vi.fn<(payload: CaptureSubmissionPayload) => void>()
    const onCancelA = vi.fn<(draft: CaptureDraftState) => void>()
    const onCancelB = vi.fn<(draft: CaptureDraftState) => void>()

    const imgA = makeSizedFile('draft-a.png', 16, 'image/png', 1)
    const itemA = createFileItem(imgA, 'album', DEFAULT_CAPTURE_LIMITS, () => 'img-a-1')
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft-a-preview')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const { rerender, unmount } = render(
      <CapturePreview
        draftKey="A"
        value={{ text: 'draft-A-body', items: [itemA] }}
        onChange={onChangeA}
        onSubmit={onSubmitA}
        onCancel={onCancelA}
      />,
    )

    // Populate unsubmitted external draft, trigger cancel warning & announcement under draft A
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'private-synthetic-A')
    await user.type(screen.getByLabelText('所在设备或存储名（可选）'), 'workstation-A')
    await user.type(screen.getByLabelText('补充说明（可选）'), 'secret-note-A')
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancelA).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('尚未点击「添加位置引用」')
    expect(screen.getByRole('status').textContent).not.toBe('')
    expect(createSpy).toHaveBeenCalled()

    // Switch draftKey A -> B on the SAME mount point with empty draft B and fresh callbacks
    rerender(
      <CapturePreview
        draftKey="B"
        value={{ text: '', items: [] }}
        onChange={onChangeB}
        onSubmit={onSubmitB}
        onCancel={onCancelB}
      />,
    )

    // Zero stale text, open form, alerts, announcements, or previews from draft A in draft B DOM
    expect(document.body.textContent).not.toContain('private-synthetic-A')
    expect(screen.queryByDisplayValue('private-synthetic-A')).toBeNull()
    expect(screen.queryByDisplayValue('workstation-A')).toBeNull()
    expect(screen.queryByDisplayValue('secret-note-A')).toBeNull()
    expect(screen.getByRole('button', { name: '仅登记位置' }).getAttribute('aria-expanded')).toBe(
      'false',
    )
    expect(screen.queryByRole('button', { name: '添加位置引用' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('')
    expect(document.querySelectorAll('img')).toHaveLength(0)
    expect(revokeSpy).toHaveBeenCalledWith('blob:draft-a-preview')

    // Opening external form under draft B shows completely empty inputs and never writes A's locator to B
    await user.click(screen.getByRole('button', { name: '仅登记位置' }))
    expect((screen.getByLabelText('文件或目录位置（必填）') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('所在设备或存储名（可选）') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('补充说明（可选）') as HTMLInputElement).value).toBe('')

    await user.click(screen.getByRole('button', { name: '添加位置引用' }))
    expect(onChangeB).not.toHaveBeenCalled()
    expect(onChangeA).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('不能留空')

    unmount()
  })

  test('REQ-G03-02: cancel with unsubmitted external draft blocks host unmount until user discards or adds the external ref', async () => {
    const user = userEvent.setup()

    // Path 1: host unmounts in onCancel; typing unsubmitted locator on empty draft blocks cancel until explicit discard
    {
      const onCancelSpy = vi.fn<(draft: CaptureDraftState) => void>()

      function UnmountingHost() {
        const [mounted, setMounted] = useState(true)
        const [draft, setDraft] = useState<CaptureDraftState>({ text: '', items: [] })
        if (!mounted) {
          return <div data-testid="host-closed">closed</div>
        }
        return (
          <CapturePreview
            value={draft}
            onChange={setDraft}
            onSubmit={vi.fn()}
            onCancel={(current) => {
              onCancelSpy(current)
              setMounted(false)
            }}
          />
        )
      }

      const { unmount } = render(<UnmountingHost />)
      await user.click(screen.getByRole('button', { name: '仅登记位置' }))
      const locInput = screen.getByLabelText('文件或目录位置（必填）') as HTMLInputElement
      await user.type(locInput, 'unsaved-nmr-path')

      // Clicking 取消 must NOT invoke onCancel or unmount host; typed input & alert stay visible
      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(onCancelSpy).not.toHaveBeenCalled()
      expect(screen.queryByTestId('host-closed')).toBeNull()
      expect((screen.getByLabelText('文件或目录位置（必填）') as HTMLInputElement).value).toBe(
        'unsaved-nmr-path',
      )
      expect(screen.getByRole('alert').textContent).toContain('尚未点击「添加位置引用」')
      expect(screen.getByRole('status').textContent).toContain('外部位置草稿')

      // Collapsing external form and clicking 取消 still blocks unmount and re-opens form with input preserved
      await user.click(screen.getByRole('button', { name: '收起' }))
      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(onCancelSpy).not.toHaveBeenCalled()
      expect(screen.queryByTestId('host-closed')).toBeNull()
      expect((screen.getByLabelText('文件或目录位置（必填）') as HTMLInputElement).value).toBe(
        'unsaved-nmr-path',
      )

      // Explicitly discarding the pending draft then clicking 取消 allows host to unmount cleanly
      await user.click(screen.getByRole('button', { name: '放弃未添加的位置草稿' }))
      expect(screen.getByRole('button', { name: '仅登记位置' }).getAttribute('aria-expanded')).toBe(
        'false',
      )
      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(onCancelSpy).toHaveBeenCalledTimes(1)
      expect(onCancelSpy.mock.calls[0]![0]).toEqual({ text: '', items: [] })
      expect(screen.getByTestId('host-closed')).toBeTruthy()
      unmount()
    }

    // Path 2: adding the external ref first lets 取消 pass the draft WITH the added external ref item and unmount
    {
      const onCancelSpy = vi.fn<(draft: CaptureDraftState) => void>()

      function UnmountingAddHost() {
        const [mounted, setMounted] = useState(true)
        const [draft, setDraft] = useState<CaptureDraftState>({ text: '带外链草稿', items: [] })
        if (!mounted) {
          return <div data-testid="host-closed-added">closed-added</div>
        }
        return (
          <CapturePreview
            value={draft}
            onChange={setDraft}
            onSubmit={vi.fn()}
            onCancel={(current) => {
              onCancelSpy(current)
              setMounted(false)
            }}
          />
        )
      }

      const { unmount } = render(<UnmountingAddHost />)
      await user.click(screen.getByRole('button', { name: '仅登记位置' }))
      await user.type(screen.getByLabelText('文件或目录位置（必填）'), 'NMR_L22/2/fid')
      await user.type(screen.getByLabelText('所在设备或存储名（可选）'), 'Bruker-600')

      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(onCancelSpy).not.toHaveBeenCalled()
      expect(screen.queryByTestId('host-closed-added')).toBeNull()

      await user.click(screen.getByRole('button', { name: '添加位置引用' }))
      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(onCancelSpy).toHaveBeenCalledTimes(1)
      expect(onCancelSpy.mock.calls[0]![0].text).toBe('带外链草稿')
      expect(onCancelSpy.mock.calls[0]![0].items).toEqual([
        expect.objectContaining({
          kind: 'external',
          locator: 'NMR_L22/2/fid',
          device: 'Bruker-600',
        }),
      ])
      expect(screen.getByTestId('host-closed-added')).toBeTruthy()
      unmount()
    }
  })

  test('REQ-G03-02: late file-input and retake changes remain blocked after cancel, disabled transition, and draftKey switch', async () => {
    const user = userEvent.setup()
    const onChangeA = vi.fn<(next: CaptureDraftState) => void>()
    const onChangeB = vi.fn<(next: CaptureDraftState) => void>()
    const onCancel = vi.fn<(draft: CaptureDraftState) => void>()

    const existing = createFileItem(
      makeSizedFile('orig.jpg', 12, 'image/jpeg', 1),
      'camera',
      DEFAULT_CAPTURE_LIMITS,
      () => 'orig-1',
    )

    const { rerender, unmount } = render(
      <CapturePreview
        draftKey="A"
        value={{ text: 'A', items: [existing] }}
        onChange={onChangeA}
        onSubmit={vi.fn()}
        onCancel={onCancel}
        disabled={false}
      />,
    )

    // 1. Armed file input invalidated by 取消
    const filesInput = screen.getByTestId('capture-files-input') as HTMLInputElement
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    fireEvent.change(filesInput, {
      target: { files: [makeSizedFile('after-cancel.txt', 8, 'text/plain', 2)] },
    })
    expect(onChangeA).not.toHaveBeenCalled()

    // 2. Armed album input invalidated by disabled=true even after re-enabling
    const albumInput = screen.getByTestId('capture-album-input') as HTMLInputElement
    await user.click(screen.getByRole('button', { name: '相册多选' }))
    rerender(
      <CapturePreview
        draftKey="A"
        value={{ text: 'A', items: [existing] }}
        onChange={onChangeA}
        onSubmit={vi.fn()}
        onCancel={onCancel}
        disabled={true}
      />,
    )
    fireEvent.change(albumInput, {
      target: { files: [makeSizedFile('while-disabled.png', 10, 'image/png', 3)] },
    })
    rerender(
      <CapturePreview
        draftKey="A"
        value={{ text: 'A', items: [existing] }}
        onChange={onChangeA}
        onSubmit={vi.fn()}
        onCancel={onCancel}
        disabled={false}
      />,
    )
    fireEvent.change(albumInput, {
      target: { files: [makeSizedFile('after-reenable.png', 10, 'image/png', 4)] },
    })
    expect(onChangeA).not.toHaveBeenCalled()

    // 3. Armed retake input invalidated immediately on draftKey A -> B switch
    const retakeInput = screen.getByTestId('capture-retake-input') as HTMLInputElement
    await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：orig.jpg' }))
    rerender(
      <CapturePreview
        draftKey="B"
        value={{ text: 'B', items: [] }}
        onChange={onChangeB}
        onSubmit={vi.fn()}
        onCancel={onCancel}
        disabled={false}
      />,
    )
    fireEvent.change(retakeInput, {
      target: { files: [makeSizedFile('stale-retake.jpg', 14, 'image/jpeg', 5)] },
    })
    expect(onChangeA).not.toHaveBeenCalled()
    expect(onChangeB).not.toHaveBeenCalled()

    unmount()
  })

  test('REQ-G03-03: cross-draft file picker reopen isolates inputA from inputB, rejects private-A.txt without consuming B, and lets B pick normally', async () => {
    const user = userEvent.setup()
    const onChangeA = vi.fn<(next: CaptureDraftState) => void>()
    const onChangeB = vi.fn<(next: CaptureDraftState) => void>()
    const onChangeA2 = vi.fn<(next: CaptureDraftState) => void>()

    const { rerender, unmount } = render(
      <CapturePreview
        draftKey="A"
        value={{ text: 'draft-A', items: [] }}
        onChange={onChangeA}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    // Draft A opens "选择文件" and caller retains inputA
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    const inputA = screen.getByTestId('capture-files-input') as HTMLInputElement

    // Rerender empty draft B on the SAME mount point and open "选择文件" again
    rerender(
      <CapturePreview
        draftKey="B"
        value={{ text: '', items: [] }}
        onChange={onChangeB}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    const inputB = screen.getByTestId('capture-files-input') as HTMLInputElement

    expect(inputB).not.toBe(inputA)
    expect(inputA.isConnected).toBe(false)
    expect(inputB.isConnected).toBe(true)

    // Late change on retained inputA must be rejected AND must not consume B's active selection
    const privateAFile = makeSizedFile('private-A.txt', 16, 'text/plain', 1)
    fireEvent.change(inputA, { target: { files: [privateAFile] } })
    expect(onChangeA).not.toHaveBeenCalled()
    expect(onChangeB).not.toHaveBeenCalled()

    // B's own selection on inputB still succeeds cleanly
    const validBFile = makeSizedFile('valid-B.txt', 24, 'text/plain', 2)
    fireEvent.change(inputB, { target: { files: [validBFile] } })
    expect(onChangeA).not.toHaveBeenCalled()
    expect(onChangeB).toHaveBeenCalledTimes(1)
    const nextB = onChangeB.mock.calls[0]![0]
    expect(nextB.items).toHaveLength(1)
    expect(nextB.items[0]?.kind === 'file' && nextB.items[0].file).toBe(validBFile)
    expect(nextB.items[0]?.kind === 'file' && nextB.items[0].name).toBe('valid-B.txt')

    // Even after B completes (active binding now null), another late change on inputA is still rejected
    fireEvent.change(inputA, {
      target: { files: [makeSizedFile('private-A-again.txt', 12, 'text/plain', 3)] },
    })
    expect(onChangeB).toHaveBeenCalledTimes(1)

    // Returning to draftKey="A" still mounts a brand-new input distinct from inputA
    rerender(
      <CapturePreview
        draftKey="A"
        value={{ text: 'draft-A-return', items: [] }}
        onChange={onChangeA2}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    const inputA2 = screen.getByTestId('capture-files-input') as HTMLInputElement
    expect(inputA2).not.toBe(inputA)

    fireEvent.change(inputA, { target: { files: [privateAFile] } })
    expect(onChangeA2).not.toHaveBeenCalled()

    const freshAFile = makeSizedFile('fresh-A.txt', 20, 'text/plain', 4)
    fireEvent.change(inputA2, { target: { files: [freshAFile] } })
    expect(onChangeA2).toHaveBeenCalledTimes(1)
    expect(onChangeA2.mock.calls[0]![0].items[0]?.kind === 'file' && onChangeA2.mock.calls[0]![0].items[0].file).toBe(
      freshAFile,
    )

    unmount()
  })

  test('REQ-G03-03: repeated open in the same draft and without draftKey remounts input, rejects stale input1 without consuming input2, and accepts input2', async () => {
    const user = userEvent.setup()

    // 1. Same draftKey="A" repeated open
    {
      const onChange = vi.fn<(next: CaptureDraftState) => void>()
      const { unmount } = render(
        <CapturePreview
          draftKey="A"
          value={{ text: 'same-draft', items: [] }}
          onChange={onChange}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      )

      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const input1 = screen.getByTestId('capture-files-input') as HTMLInputElement

      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const input2 = screen.getByTestId('capture-files-input') as HTMLInputElement

      expect(input2).not.toBe(input1)
      expect(input1.isConnected).toBe(false)
      expect(input2.isConnected).toBe(true)

      fireEvent.change(input1, {
        target: { files: [makeSizedFile('stale.txt', 10, 'text/plain', 1)] },
      })
      expect(onChange).not.toHaveBeenCalled()

      const freshFile = makeSizedFile('fresh.txt', 18, 'text/plain', 2)
      fireEvent.change(input2, { target: { files: [freshFile] } })
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange.mock.calls[0]![0].items[0]?.kind === 'file' && onChange.mock.calls[0]![0].items[0].file).toBe(
        freshFile,
      )
      unmount()
    }

    // 2. Without draftKey prop (draftKey={undefined}) repeated open & cross-draft rerender
    {
      const onChangeA = vi.fn<(next: CaptureDraftState) => void>()
      const onChangeB = vi.fn<(next: CaptureDraftState) => void>()
      const { rerender, unmount } = render(
        <CapturePreview
          value={{ text: 'unkeyed-A', items: [] }}
          onChange={onChangeA}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      )

      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const input1 = screen.getByTestId('capture-files-input') as HTMLInputElement

      rerender(
        <CapturePreview
          value={{ text: '', items: [] }}
          onChange={onChangeB}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      )
      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const input2 = screen.getByTestId('capture-files-input') as HTMLInputElement

      expect(input2).not.toBe(input1)
      expect(input1.isConnected).toBe(false)

      fireEvent.change(input1, {
        target: { files: [makeSizedFile('stale-unkeyed.txt', 11, 'text/plain', 3)] },
      })
      expect(onChangeA).not.toHaveBeenCalled()
      expect(onChangeB).not.toHaveBeenCalled()

      const validFile = makeSizedFile('valid-unkeyed.txt', 19, 'text/plain', 4)
      fireEvent.change(input2, { target: { files: [validFile] } })
      expect(onChangeA).not.toHaveBeenCalled()
      expect(onChangeB).toHaveBeenCalledTimes(1)
      expect(onChangeB.mock.calls[0]![0].items[0]?.kind === 'file' && onChangeB.mock.calls[0]![0].items[0].file).toBe(
        validFile,
      )
      unmount()
    }
  })

  test('REQ-G03-03: isolates camera, album, and retake slots across draft switches and repeated opens without consuming the newer pick', async () => {
    const user = userEvent.setup()

    // 1. Camera & album cross-draft + repeated open
    {
      const onChangeA = vi.fn<(next: CaptureDraftState) => void>()
      const onChangeB = vi.fn<(next: CaptureDraftState) => void>()
      const { rerender, unmount } = render(
        <CapturePreview
          draftKey="A"
          value={{ text: 'draft-A', items: [] }}
          onChange={onChangeA}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          cameraPermission="available"
        />,
      )

      await user.click(screen.getByRole('button', { name: '拍照' }))
      const cameraInputA = screen.getByTestId('capture-camera-input') as HTMLInputElement

      await user.click(screen.getByRole('button', { name: '相册多选' }))
      const albumInputA = screen.getByTestId('capture-album-input') as HTMLInputElement

      rerender(
        <CapturePreview
          draftKey="B"
          value={{ text: '', items: [] }}
          onChange={onChangeB}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          cameraPermission="available"
        />,
      )

      // Open camera twice in B to test both draft switch and repeated open
      await user.click(screen.getByRole('button', { name: '拍照' }))
      const cameraInputB1 = screen.getByTestId('capture-camera-input') as HTMLInputElement
      expect(cameraInputB1).not.toBe(cameraInputA)

      await user.click(screen.getByRole('button', { name: '拍照' }))
      const cameraInputB2 = screen.getByTestId('capture-camera-input') as HTMLInputElement
      expect(cameraInputB2).not.toBe(cameraInputB1)
      expect(cameraInputB2).not.toBe(cameraInputA)

      await user.click(screen.getByRole('button', { name: '相册多选' }))
      const albumInputB = screen.getByTestId('capture-album-input') as HTMLInputElement
      expect(albumInputB).not.toBe(albumInputA)

      // Stale camera events (from A and B's earlier open) must NOT call onChange or consume B2
      fireEvent.change(cameraInputA, {
        target: { files: [makeSizedFile('stale-cam-A.jpg', 12, 'image/jpeg', 1)] },
      })
      fireEvent.change(cameraInputB1, {
        target: { files: [makeSizedFile('stale-cam-B1.jpg', 12, 'image/jpeg', 2)] },
      })
      fireEvent.change(albumInputA, {
        target: { files: [makeSizedFile('stale-alb-A.png', 14, 'image/png', 3)] },
      })
      expect(onChangeA).not.toHaveBeenCalled()
      expect(onChangeB).not.toHaveBeenCalled()

      // Active camera B2 and album B still complete cleanly
      const freshCam = makeSizedFile('fresh-cam-B.jpg', 16, 'image/jpeg', 4)
      fireEvent.change(cameraInputB2, { target: { files: [freshCam] } })
      expect(onChangeB).toHaveBeenCalledTimes(1)
      expect(onChangeB.mock.calls[0]![0].items[0]?.kind === 'file' && onChangeB.mock.calls[0]![0].items[0].file).toBe(
        freshCam,
      )
      expect(onChangeB.mock.calls[0]![0].items[0]?.kind === 'file' && onChangeB.mock.calls[0]![0].items[0].origin).toBe(
        'camera',
      )

      const freshAlb = makeSizedFile('fresh-alb-B.png', 18, 'image/png', 5)
      fireEvent.change(albumInputB, { target: { files: [freshAlb] } })
      expect(onChangeB).toHaveBeenCalledTimes(2)
      expect(onChangeB.mock.calls[1]![0].items[0]?.kind === 'file' && onChangeB.mock.calls[1]![0].items[0].file).toBe(
        freshAlb,
      )
      expect(onChangeB.mock.calls[1]![0].items[0]?.kind === 'file' && onChangeB.mock.calls[1]![0].items[0].origin).toBe(
        'album',
      )
      unmount()
    }

    // 2. Retake slot: cross-draft switch + same-draft repeated retake targeting different items
    {
      const itemA = createFileItem(
        makeSizedFile('shot-a.jpg', 12, 'image/jpeg', 1),
        'camera',
        DEFAULT_CAPTURE_LIMITS,
        () => 'item-a',
      )
      const itemB1 = createFileItem(
        makeSizedFile('shot-b1.jpg', 14, 'image/jpeg', 2),
        'camera',
        DEFAULT_CAPTURE_LIMITS,
        () => 'item-b1',
      )
      const itemB2 = createFileItem(
        makeSizedFile('shot-b2.jpg', 16, 'image/jpeg', 3),
        'file',
        DEFAULT_CAPTURE_LIMITS,
        () => 'item-b2',
      )

      const onChangeA = vi.fn<(next: CaptureDraftState) => void>()
      const onChangeB = vi.fn<(next: CaptureDraftState) => void>()

      const { rerender, unmount } = render(
        <CapturePreview
          draftKey="A"
          value={{ text: 'draft-A', items: [itemA] }}
          onChange={onChangeA}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          cameraPermission="available"
        />,
      )

      await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：shot-a.jpg' }))
      const retakeA = screen.getByTestId('capture-retake-input') as HTMLInputElement

      rerender(
        <CapturePreview
          draftKey="B"
          value={{ text: 'draft-B', items: [itemB1, itemB2] }}
          onChange={onChangeB}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          cameraPermission="available"
        />,
      )

      // Open retake for itemB1, then immediately open retake for itemB2
      await user.click(screen.getByRole('button', { name: '重拍/替换第 1 项：shot-b1.jpg' }))
      const retakeB1 = screen.getByTestId('capture-retake-input') as HTMLInputElement
      expect(retakeB1).not.toBe(retakeA)

      await user.click(screen.getByRole('button', { name: '重拍/替换第 2 项：shot-b2.jpg' }))
      const retakeB2 = screen.getByTestId('capture-retake-input') as HTMLInputElement
      expect(retakeB2).not.toBe(retakeB1)
      expect(retakeB2).not.toBe(retakeA)

      // Stale retake events from A and from B1 must be ignored without consuming B2
      fireEvent.change(retakeA, {
        target: { files: [makeSizedFile('stale-retake-a.jpg', 20, 'image/jpeg', 4)] },
      })
      fireEvent.change(retakeB1, {
        target: { files: [makeSizedFile('stale-retake-b1.jpg', 20, 'image/jpeg', 5)] },
      })
      expect(onChangeA).not.toHaveBeenCalled()
      expect(onChangeB).not.toHaveBeenCalled()

      // Active retake B2 replaces ONLY itemB2 and preserves itemB1
      const freshRetakeB2 = makeSizedFile('fresh-retake-b2.png', 22, 'image/png', 6)
      fireEvent.change(retakeB2, { target: { files: [freshRetakeB2] } })
      expect(onChangeB).toHaveBeenCalledTimes(1)
      const updatedItems = onChangeB.mock.calls[0]![0].items
      expect(updatedItems).toHaveLength(2)
      expect(updatedItems[0]?.kind === 'file' && updatedItems[0].id).toBe('item-b1')
      expect(updatedItems[0]?.kind === 'file' && updatedItems[0].file).toBe(itemB1.file)
      expect(updatedItems[1]?.kind === 'file' && updatedItems[1].id).toBe('item-b2')
      expect(updatedItems[1]?.kind === 'file' && updatedItems[1].file).toBe(freshRetakeB2)
      expect(updatedItems[1]?.kind === 'file' && updatedItems[1].origin).toBe('file')
      unmount()
    }

    // 3. Verify identical cross-draft & repeated-open isolation under React <StrictMode>
    {
      const strictOnChangeA = vi.fn<(next: CaptureDraftState) => void>()
      const strictOnChangeB = vi.fn<(next: CaptureDraftState) => void>()
      const { rerender, unmount } = render(
        <StrictMode>
          <CapturePreview
            draftKey="strict-A"
            value={{ text: 'A', items: [] }}
            onChange={strictOnChangeA}
            onSubmit={vi.fn()}
            onCancel={vi.fn()}
          />
        </StrictMode>,
      )

      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const strictInputA = screen.getByTestId('capture-files-input') as HTMLInputElement

      rerender(
        <StrictMode>
          <CapturePreview
            draftKey="strict-B"
            value={{ text: '', items: [] }}
            onChange={strictOnChangeB}
            onSubmit={vi.fn()}
            onCancel={vi.fn()}
          />
        </StrictMode>,
      )
      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const strictInputB1 = screen.getByTestId('capture-files-input') as HTMLInputElement
      await user.click(screen.getByRole('button', { name: '选择文件' }))
      const strictInputB2 = screen.getByTestId('capture-files-input') as HTMLInputElement

      expect(strictInputB1).not.toBe(strictInputA)
      expect(strictInputB2).not.toBe(strictInputB1)
      expect(strictInputB2).not.toBe(strictInputA)

      fireEvent.change(strictInputA, {
        target: { files: [makeSizedFile('strict-private-A.txt', 10, 'text/plain', 7)] },
      })
      fireEvent.change(strictInputB1, {
        target: { files: [makeSizedFile('strict-stale-B1.txt', 10, 'text/plain', 8)] },
      })
      expect(strictOnChangeA).not.toHaveBeenCalled()
      expect(strictOnChangeB).not.toHaveBeenCalled()

      const strictValidB = makeSizedFile('strict-valid-B.txt', 20, 'text/plain', 9)
      fireEvent.change(strictInputB2, { target: { files: [strictValidB] } })
      expect(strictOnChangeB).toHaveBeenCalledTimes(1)
      expect(
        strictOnChangeB.mock.calls[0]![0].items[0]?.kind === 'file' &&
          strictOnChangeB.mock.calls[0]![0].items[0].file,
      ).toBe(strictValidB)
      unmount()
    }
  })
})
