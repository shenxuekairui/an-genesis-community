// @vitest-environment jsdom
import { createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { DraftPort } from '../../../../contracts/drafts.ts'
import { exampleSession } from '../../../../contracts/examples.ts'
import { createDraftId } from '../capture/index.ts'
import { MobileCapturePage } from './MobileCapturePage.tsx'
import type { MobileCaptureHandle } from './types.ts'

afterEach(cleanup)

function openEditor(notebook = false) {
  const controller = createRef<MobileCaptureHandle>()
  const request = vi.fn()
  const save = vi.fn<DraftPort['save']>(async input => ({
    draftId: input.draftId, version: input.expectedVersion + 1, state: { state: 'local' },
  }))
  render(<MobileCapturePage session={exampleSession} controllerRef={controller}
    initialDraftId={createDraftId()} initialDraft={{ text: '', items: [] }}
    draftPort={{ save, retry: vi.fn(), cancel: vi.fn(), subscribe: () => () => {} }}
    notebook={notebook ? { back: vi.fn(), storage: '仅存本机' } : undefined}
    onRootExit={vi.fn()} onRequestNativeCapture={request} />)
  return { save, request, controller }
}

test('从本机草稿进入只显示一组标题、状态和主保存，不改变可选标题与正文的提交', async () => {
  const { save } = openEditor()
  expect(screen.queryByTestId('mobile-nav-top-bar')).toBeNull()
  expect(screen.getByRole('heading', { name: '快记' })).toBeTruthy()
  const panel = within(screen.getByTestId('mobile-capture-note-panel'))
  expect(panel.queryByRole('heading')).toBeNull()
  expect(panel.queryByRole('button', { name: '保存快记' })).toBeNull()
  const submit = screen.getByTestId('mobile-capture-save-btn')
  expect(submit).toHaveProperty('disabled', true)
  fireEvent.click(panel.getByRole('button', { name: '添加标题' }))
  fireEvent.change(panel.getByPlaceholderText(/Cu 催化剂/), { target: { value: '合成记录' } })
  fireEvent.change(panel.getByPlaceholderText(/记下实验现象/), { target: { value: '起泡' } })
  expect(screen.getByText('未保存')).toBeTruthy()
  fireEvent.click(submit)
  await screen.findByTestId('mobile-capture-new-draft-btn')
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0]![0].text).toBe('合成记录\n起泡')
  expect(screen.getByText('已存本机')).toBeTruthy()
  expect(screen.getByTestId('mobile-capture-version-badge').textContent).toContain('基线 v1')
})

test('原生采集取消、切换面板和离开确认都不丢正文', async () => {
  const { request, controller, save } = openEditor()
  const body = screen.getByLabelText('实验快记正文')
  fireEvent.change(body, { target: { value: '暂不离开' } })
  for (const id of ['shoot', 'album', 'files']) {
    fireEvent.click(screen.getByTestId('mobile-capture-' + id + '-btn'))
    fireEvent.click(screen.getByTestId('mobile-capture-cancel-pending-native-btn'))
  }
  expect(request.mock.calls.map(([action]) => action.kind)).toEqual(['camera-append', 'album-pick', 'file-import'])
  fireEvent.click(screen.getByTestId('mobile-capture-tab-attachments'))
  expect(screen.getAllByTestId('mobile-capture-action-toolbar')).toHaveLength(1)
  fireEvent.click(screen.getByTestId('mobile-capture-tab-note'))
  expect(screen.getByLabelText('实验快记正文')).toBe(body)
  fireEvent.click(within(screen.getByTestId('quick-note-footer')).getByRole('button', { name: '取消' }))
  const dialog = within(await screen.findByRole('dialog', { name: '离开前确认未保存的快记' }))
  expect(dialog.getByRole('button', { name: '放弃未保存内容' })).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: '继续编辑' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(body).toHaveProperty('value', '暂不离开')
  act(() => { controller.current!.handleBack() })
  expect(await screen.findByRole('dialog')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
})

test('手机原件页只保留一组原生入口，一次操作只调一次采集', () => {
  const { request, save } = openEditor(true)
  fireEvent.click(screen.getByTestId('mobile-capture-tab-attachments'))
  for (const name of [/^拍照$/, /^相册(多选)?$/, /^(选择)?文件$/]) {
    fireEvent.click(screen.getByRole('button', { name }))
    fireEvent.click(screen.getByTestId('mobile-capture-cancel-pending-native-btn'))
  }
  expect(request.mock.calls.map(([action]) => action.kind)).toEqual(['camera-append', 'album-pick', 'file-import'])
  expect(screen.queryByRole('button', { name: '仅登记位置' })).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

test('快记缩略图按原件身份预览，取消重拍和移除均不丢正文，确认只移除指定照片', () => {
  let seq = 0
  const create = vi.fn(() => 'blob:test-' + ++seq)
  const revoke = vi.fn()
  class LocalURL extends URL {
    static override createObjectURL = create
    static override revokeObjectURL = revoke
  }
  vi.stubGlobal('URL', LocalURL)
  try {
    const { request, controller, save } = openEditor(true)
    const view = controller.current!
    const body = screen.getByLabelText('实验快记正文')
    fireEvent.change(body, { target: { value: '两张同名照片' } })
    const sameName = (value: string) => new File([value], '样品.jpg', { type: 'image/jpeg' })
    const first = sameName('A')
    const second = sameName('B')
    fireEvent.click(screen.getByTestId('mobile-capture-shoot-btn'))
    act(() => { expect(view.completeNativeCapture(request.mock.calls[0]![0], [first, second])).toBe(true) })
    const ids = view.getState().itemIds
    const tile = (i: number) => screen.getByTestId('mobile-capture-select-item-' + ids[i])
    const src = (i: number) => tile(i).querySelector('img')!.getAttribute('src')
    const dialog = () => within(screen.getByRole('dialog', { name: '原件预览' }))
    const action = (name: string) => fireEvent.click(dialog().getByRole('button', { name }))
    expect(create.mock.calls).toEqual([[first], [second]])
    expect(src(0)).not.toBe(src(1))
    const original = src(0)
    const retained = src(1)
    fireEvent.click(tile(0))
    action('重拍')
    expect(request.mock.calls[1]![0]).toMatchObject({ kind: 'camera-retake', targetItemId: ids[0] })
    act(() => { expect(view.cancelNativeCapture(request.mock.calls[1]![0])).toBe(true) })
    expect(src(0)).toBe(original)
    fireEvent.click(tile(0))
    action('重拍')
    act(() => { expect(view.completeNativeCapture(request.mock.calls[2]![0], [sameName('C')])).toBe(true) })
    expect(view.getState().itemIds).toEqual(ids)
    expect(src(0)).not.toBe(original)
    expect(src(1)).toBe(retained)
    expect(revoke).toHaveBeenCalledWith(original)
    const replacement = src(0)
    fireEvent.click(tile(0))
    action('移除')
    action('取消')
    expect(view.getState().itemIds).toEqual(ids)
    action('移除')
    action('确认移除')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(view.getState().itemIds).toEqual([ids[1]])
    expect(revoke).toHaveBeenCalledWith(replacement)
    expect(src(1)).toBe(retained)
    expect(revoke).not.toHaveBeenCalledWith(retained)
    expect(body).toHaveProperty('value', '两张同名照片')
    expect(save).not.toHaveBeenCalled()
    cleanup()
    expect(revoke).toHaveBeenCalledWith(retained)
  } finally {
    cleanup()
    vi.unstubAllGlobals()
  }
})
