// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { HomeContent } from './HomeContent.tsx'
import { DEV_PREVIEW_DATA } from './dev-preview.ts'

afterEach(cleanup)

describe('HomeContent', () => {
  test('renders empty state guidance and triggers manual capture from CTA button', async () => {
    const user = userEvent.setup()
    const onCaptureSelect = vi.fn()

    render(
      <HomeContent
        saveState={{ state: 'unsaved' }}
        statusNote="尚未接入持久化存储，仅验证交互布局。"
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={onCaptureSelect}
      />,
    )

    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.getByText('尚未接入持久化存储，仅验证交互布局。')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '最近打开' })).toBeTruthy()
    expect(screen.getByText('暂无最近打开记录')).toBeTruthy()
    expect(screen.queryByText('空间里还没有记录')).toBeNull()
    expect(screen.getByRole('heading', { name: '需要判断' })).toBeTruthy()
    expect(screen.getByText('暂无已列出的待判断条目')).toBeTruthy()

    const firstRecordBtn = screen.getByRole('button', { name: '开始第一条记录' })
    await user.click(firstRecordBtn)

    expect(onCaptureSelect).toHaveBeenCalledTimes(1)
    expect(onCaptureSelect).toHaveBeenCalledWith('manual', firstRecordBtn)
  })

  test('invokes onCaptureSelect with exact action id and button element for all 4 capture actions', async () => {
    const user = userEvent.setup()
    const onCaptureSelect = vi.fn()

    render(
      <HomeContent
        saveState={{ state: 'local' }}
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={onCaptureSelect}
      />,
    )

    const cameraBtn = screen.getByRole('button', { name: /拍照或选图/ })
    const pasteBtn = screen.getByRole('button', { name: /粘贴资料/ })
    const manualBtn = screen.getByRole('button', { name: /手动记录/ })
    const fileBtn = screen.getByRole('button', { name: /导入文件/ })

    await user.click(cameraBtn)
    await user.click(pasteBtn)
    await user.click(manualBtn)
    await user.click(fileBtn)

    expect(onCaptureSelect).toHaveBeenCalledTimes(4)
    expect(onCaptureSelect.mock.calls).toEqual([
      ['camera', cameraBtn],
      ['paste', pasteBtn],
      ['manual', manualBtn],
      ['file', fileBtn],
    ])
  })

  test('renders synthetic preview banner, lists, and fires recent/pending item callbacks with exact ids', async () => {
    const user = userEvent.setup()
    const onCaptureSelect = vi.fn()
    const onOpenRecent = vi.fn()
    const onOpenPending = vi.fn()

    render(
      <HomeContent
        session={DEV_PREVIEW_DATA.session}
        saveState={{ state: 'synced' }}
        previewBanner={DEV_PREVIEW_DATA.banner}
        recentItems={DEV_PREVIEW_DATA.recentItems}
        pendingItems={DEV_PREVIEW_DATA.pendingItems}
        onCaptureSelect={onCaptureSelect}
        onOpenRecent={onOpenRecent}
        onOpenPending={onOpenPending}
        extraSlot={<div data-testid="extra-slot">扩展预览区</div>}
      />,
    )

    const banner = screen.getByRole('note')
    expect(banner.getAttribute('data-preview-banner')).toBe('true')
    expect(banner.textContent).toContain(DEV_PREVIEW_DATA.banner)

    const recentSection = screen.getByRole('region', { name: '最近打开' })
    const recentList = within(recentSection).getByRole('list')
    expect(within(recentList).getAllByRole('listitem')).toHaveLength(
      DEV_PREVIEW_DATA.recentItems.length,
    )

    for (const item of DEV_PREVIEW_DATA.recentItems) {
      expect(within(recentList).getByText(item.title)).toBeTruthy()
      expect(within(recentList).getByText(item.meta)).toBeTruthy()
      const btn = within(recentList).getByRole('button', {
        name: `${item.actionLabel}：${item.title}`,
      })
      expect(btn.textContent).toBe(item.actionLabel)
      await user.click(btn)
      expect(onOpenRecent).toHaveBeenLastCalledWith(item.id, btn)
    }

    const pendingSection = screen.getByRole('region', { name: '需要判断' })
    const pendingList = within(pendingSection).getByRole('list')
    expect(within(pendingList).getAllByRole('listitem')).toHaveLength(
      DEV_PREVIEW_DATA.pendingItems.length,
    )

    for (const item of DEV_PREVIEW_DATA.pendingItems) {
      expect(within(pendingList).getByText(item.title)).toBeTruthy()
      expect(within(pendingList).getByText(item.detail)).toBeTruthy()
      const btn = within(pendingList).getByRole('button', {
        name: `${item.actionLabel}：${item.title}`,
      })
      expect(btn.textContent).toBe(item.actionLabel)
      await user.click(btn)
      expect(onOpenPending).toHaveBeenLastCalledWith(item.id, btn)
    }

    expect(screen.getByTestId('extra-slot')).toBeTruthy()
  })

  test('wires SaveStatus retry and conflict diff callbacks and never claims 已同步 on partial state', async () => {
    const user = userEvent.setup()
    const onCaptureSelect = vi.fn()
    const onRetrySync = vi.fn()
    const onInspectConflict = vi.fn()

    const { rerender } = render(
      <HomeContent
        saveState={{ state: 'partial', pendingCount: 2 }}
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={onCaptureSelect}
        onRetrySync={onRetrySync}
        onInspectConflict={onInspectConflict}
      />,
    )

    expect(screen.getByText('附件待传 2 项')).toBeTruthy()
    expect(screen.queryByText('已同步')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(screen.queryByRole('button', { name: '查看差异' })).toBeNull()

    rerender(
      <HomeContent
        saveState={{ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }}
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={onCaptureSelect}
        onRetrySync={onRetrySync}
        onInspectConflict={onInspectConflict}
      />,
    )

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetrySync).toHaveBeenCalledTimes(1)

    rerender(
      <HomeContent
        saveState={{ state: 'conflict', baseVersion: 1, currentVersion: 3 }}
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={onCaptureSelect}
        onRetrySync={onRetrySync}
        onInspectConflict={onInspectConflict}
      />,
    )

    await user.click(screen.getByRole('button', { name: '查看差异' }))
    expect(onInspectConflict).toHaveBeenCalledTimes(1)
  })

  test('REQ-G01-01: empty pendingItems never contradicts active conflict or failed saveState', () => {
    const { rerender } = render(
      <HomeContent
        saveState={{ state: 'conflict', baseVersion: 1, currentVersion: 2 }}
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={vi.fn()}
      />,
    )
    expect(screen.getByText('存在待处理的版本冲突')).toBeTruthy()
    expect(screen.queryByText(/当前没有待处理或冲突项/)).toBeNull()
    expect(screen.queryByText(/暂无已列出的待判断条目/)).toBeNull()

    rerender(
      <HomeContent
        saveState={{ state: 'failed', code: 'LOCAL_QUOTA', localCopy: false }}
        recentItems={[]}
        pendingItems={[]}
        onCaptureSelect={vi.fn()}
      />,
    )
    expect(screen.getByText('存在待处理的保存或同步失败')).toBeTruthy()
  })
})
