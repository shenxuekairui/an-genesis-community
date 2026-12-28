// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { saveExamples } from '../../../contracts/examples.ts'
import type { SaveState } from '../../../contracts/core.ts'
import { AppShell, CaptureActions, Dialog, SaveStatus } from './index.ts'

afterEach(cleanup)

describe('SaveStatus', () => {
  test('renders all seven contract save states with distinct text, icons, and live roles', () => {
    const onRetry = vi.fn()
    const onInspectConflict = vi.fn()

    render(
      <div>
        {saveExamples.map((item, idx) => (
          <SaveStatus
            key={`${item.state}-${idx}`}
            value={item}
            onRetry={onRetry}
            onInspectConflict={onInspectConflict}
          />
        ))}
      </div>,
    )

    expect(screen.getByText('未保存')).toBeTruthy()
    expect(screen.getByText('仅本机')).toBeTruthy()
    expect(screen.getByText('同步中')).toBeTruthy()
    expect(screen.getByText('附件待传 1 项')).toBeTruthy()
    expect(screen.getByText('已同步')).toBeTruthy()
    expect(screen.getByText('失败')).toBeTruthy()
    expect(screen.getByText('版本冲突')).toBeTruthy()

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(screen.getAllByRole('status')).toHaveLength(5)
  })

  test('partial state never displays 已同步 and triggers no retry/conflict buttons', () => {
    const partial: SaveState = { state: 'partial', pendingCount: 3 }
    render(<SaveStatus value={partial} onRetry={vi.fn()} onInspectConflict={vi.fn()} />)

    expect(screen.getByText('附件待传 3 项')).toBeTruthy()
    expect(screen.queryByText('已同步')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(screen.queryByRole('button', { name: '查看差异' })).toBeNull()
  })

  test('failed state distinguishes localCopy true vs false and emits retry event', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()

    const { rerender } = render(
      <SaveStatus value={{ state: 'failed', code: 'LOCAL_QUOTA', localCopy: false }} onRetry={onRetry} />,
    )
    expect(screen.getByText(/尚未写入本机存储/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(
      <SaveStatus value={{ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }} onRetry={onRetry} />,
    )
    expect(screen.getByText(/本机副本已保留/)).toBeTruthy()

    rerender(
      <SaveStatus value={{ state: 'failed', code: 'LOCAL_QUOTA', localCopy: false }} compact />,
    )
    expect(screen.getByText('失败（未存本机）')).toBeTruthy()

    rerender(
      <SaveStatus value={{ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }} compact />,
    )
    expect(screen.getByText('失败（保留本机）')).toBeTruthy()
  })

  test('REQ-G01-01: custom detail never hides failed localCopy state and invalid pendingCount never fabricates 1', () => {
    const { rerender } = render(
      <SaveStatus
        value={{ state: 'failed', code: 'LOCAL_QUOTA', localCopy: false }}
        detail="容量不足"
      />,
    )
    expect(screen.getByText(/容量不足/)).toBeTruthy()
    expect(screen.getByText(/尚未写入本机存储/)).toBeTruthy()

    rerender(
      <SaveStatus
        value={{ state: 'failed', code: 'LOCAL_QUOTA', localCopy: true }}
        detail="容量不足"
      />,
    )
    expect(screen.getByText(/容量不足/)).toBeTruthy()
    expect(screen.getByText(/本机副本已保留/)).toBeTruthy()

    for (const invalidCount of [0, -2, Number.NaN, 1.5]) {
      rerender(<SaveStatus value={{ state: 'partial', pendingCount: invalidCount }} />)
      expect(screen.getByText('附件待传数量异常')).toBeTruthy()
      expect(screen.queryByText('附件待传 1 项')).toBeNull()
      expect(screen.queryByText('已同步')).toBeNull()
      expect(screen.getByRole('alert')).toBeTruthy()
    }
  })

  test('conflict state displays versions and emits inspect event', async () => {
    const user = userEvent.setup()
    const onInspect = vi.fn()

    render(
      <SaveStatus
        value={{ state: 'conflict', baseVersion: 2, currentVersion: 5 }}
        onInspectConflict={onInspect}
      />,
    )
    expect(screen.getByText(/v2.*v5/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '查看差异' }))
    expect(onInspect).toHaveBeenCalledTimes(1)
  })
})

describe('CaptureActions', () => {
  test('triggers all four capture callbacks with action id and button element', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()

    render(<CaptureActions onSelect={onSelect} />)

    await user.click(screen.getByRole('button', { name: /拍照或选图/ }))
    await user.click(screen.getByRole('button', { name: /粘贴资料/ }))
    await user.click(screen.getByRole('button', { name: /手动记录/ }))
    await user.click(screen.getByRole('button', { name: /导入文件/ }))

    expect(onSelect.mock.calls.map((c) => c[0])).toEqual(['camera', 'paste', 'manual', 'file'])
    for (const call of onSelect.mock.calls) {
      expect(call[1]).toBeInstanceOf(HTMLButtonElement)
    }
  })
})

describe('Dialog', () => {
  test('a queued close from the previous opening cannot dismiss a reopened dialog', () => {
    const onClose = vi.fn()
    const panel = (open: boolean) => (
      <Dialog open={open} title="确认操作" onClose={onClose}>请核对</Dialog>
    )
    const view = render(panel(true))
    const dialog = screen.getByRole('dialog') as HTMLDialogElement
    view.rerender(panel(false))
    view.rerender(panel(true))
    expect(dialog.open).toBe(true)
    // A native close notification can arrive after the next showModal().
    dialog.dispatchEvent(new Event('close'))
    expect(onClose).not.toHaveBeenCalled()
    dialog.removeAttribute('open')
    dialog.dispatchEvent(new Event('close'))
    expect(onClose).toHaveBeenCalledExactlyOnceWith('dismiss')
  })

  test('opens, cancels via Escape or close button, and restores focus to invoker', async () => {
    const user = userEvent.setup()
    const reasons: string[] = []

    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            打开面板
          </button>
          <Dialog
            open={open}
            title="测试交互面板"
            description="用于验证关闭与焦点恢复。"
            onClose={(reason) => {
              reasons.push(reason)
              setOpen(false)
            }}
          >
            <p>面板内容</p>
          </Dialog>
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开面板' })
    await user.click(trigger)
    expect(screen.getByRole('heading', { name: '测试交互面板' })).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(reasons).toEqual(['cancel'])
    expect(document.activeElement).toBe(trigger)

    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: '关闭对话框' }))
    expect(reasons).toEqual(['cancel', 'cancel'])
    expect(document.activeElement).toBe(trigger)
  })

  test('REQ-G01-02: moves focus to fallback target when original invoker becomes hidden', async () => {
    const user = userEvent.setup()

    function ResizeHarness() {
      const [open, setOpen] = useState(false)
      const [hideInvoker, setHideInvoker] = useState(false)
      return (
        <div>
          <button
            type="button"
            style={hideInvoker ? { display: 'none' } : undefined}
            onClick={() => setOpen(true)}
          >
            桌面新建
          </button>
          <button type="button" data-fallback-btn="true">
            移动添加
          </button>
          <button type="button" onClick={() => setHideInvoker(true)}>
            模拟缩屏隐藏原按钮
          </button>
          <Dialog
            open={open}
            title="跨宽焦点测试"
            onClose={() => setOpen(false)}
            getFallbackFocusTarget={() =>
              document.querySelector('[data-fallback-btn="true"]') as HTMLElement | null
            }
          >
            <p>测试内容</p>
          </Dialog>
        </div>
      )
    }

    render(<ResizeHarness />)
    await user.click(screen.getByRole('button', { name: '桌面新建' }))
    await user.click(screen.getByRole('button', { name: '模拟缩屏隐藏原按钮' }))
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '移动添加' }))
  })
})

describe('AppShell', () => {
  test('supports collapsible sidebar, search submission, back action, and mobile bottom nav', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    const onSearchSubmit = vi.fn()
    const onBack = vi.fn()
    const onMobileTabAction = vi.fn()

    function Harness() {
      const [query, setQuery] = useState('')
      return (
        <AppShell
          activeNav="workbench"
          onNavigate={onNavigate}
          onMobileTabAction={onMobileTabAction}
          pageTitle="工作台"
          searchQuery={query}
          onSearchChange={setQuery}
          onSearchSubmit={onSearchSubmit}
          showBack
          onBack={onBack}
          defaultSidebarCollapsed={false}
        >
          <p>主体内容</p>
        </AppShell>
      )
    }

    render(<Harness />)
    expect(screen.getByRole('main')).toBeTruthy()

    const toggle = screen.getByRole('button', { name: '收起侧栏导航' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await user.click(toggle)
    expect(screen.getByRole('button', { name: '展开侧栏导航' }).getAttribute('aria-expanded')).toBe('false')

    await user.type(screen.getByLabelText('全局查找'), '苹果酸 pH 2.5{Enter}')
    expect(onSearchSubmit).toHaveBeenCalledWith('苹果酸 pH 2.5')

    await user.click(screen.getByRole('button', { name: '返回' }))
    expect(onBack).toHaveBeenCalledTimes(1)

    const mobileNav = screen.getByRole('navigation', { name: '移动端主导航' })
    await user.click(within(mobileNav).getByRole('button', { name: '添加' }))
    expect(onMobileTabAction).toHaveBeenCalledWith('add', expect.any(HTMLButtonElement))
  })
})
